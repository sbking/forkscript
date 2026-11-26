import { Code, codeFromJson, codeToJson, type CodeJson } from "./code.js"
import { setActiveWorld } from "./world.js"
import { Cell, CodeFlags, EMPTY_CELLS, HOLE, Op, PutKind } from "./opcodes.js"
import { getInternalPrelude, internalCode, VmIntrinsic } from "./prelude/internal.js"
import { compiledPrelude } from "./prelude/prelude.js"
import { type AstNode, PendingThrow, rangeError, Throw, typeError } from "./runtime/model.js"
import type { Interpreter } from "./runtime/interpreter.js"
import { createErrorValue } from "./runtime/intrinsics.js"
import { unchanged } from "./runtime/intrinsic-names.js"
import { fn, methods, native, receiver } from "./runtime/native.js"
import {
  Arguments,
  Arr,
  ArrayBufferObj,
  BoundFn,
  Bytes,
  Callable,
  DateObj,
  define,
  defineAccessor,
  ErrorObj,
  Fn,
  GeneratorObj,
  get,
  hidden,
  HostNamespace,
  IteratorObj,
  keys,
  MapObj,
  Native,
  Obj,
  Opaque,
  Position,
  PromiseObj,
  readonly,
  RegExpObj,
  Resolver,
  SetObj,
  type Slot,
  StackSlot,
  type Value,
} from "./runtime/objects.js"
import { capability } from "./runtime/promises.js"
import { Interruption, MAX_CALL_DEPTH, Push } from "./runtime/signals.js"
import { deleted, OrderedTable } from "./runtime/table.js"
import { type Combination, type Job, Resolving, type Reaction } from "./scheduler.js"
import { type ClassSpec, decode, encode, type Encoded, type Json, type Record as CodecRecord, SnapshotError } from "./snapshot/codec.js"
import { CustomIter, Frame, Mode, type Vm } from "./vm.js"
import type { SettlingTarget } from "./async.js"

/** Wildcard key in a handler object: catches any effect not matched by a specific clause. */
export const WILDCARD_KEY = "*"

/** Built-in named operation emitted by delimited sub-schedulers whenever > 1 microtask is ready. */
export const SCHEDULE_OP_NAME = "Effect.Schedule"

/**
 * Uncatchable unwind sentinel raised by `k.abort(reason?)`: skips user `catch` blocks while executing
 * every pending `finally` block along the aborted continuation's stack until it hits `Mode.ABORT_BARRIER`.
 */
export class ContinuationAbort {
  constructor(readonly reason: Value) {}
}

/** Target stored on a `Mode.ABORT_BARRIER` marker frame while `k.abort()` unwinds `finally` blocks. */
export class AbortBarrierTarget {
  constructor(
    readonly parentWorldId: number,
    readonly onAbortHooks: Array<Callable>,
    readonly reason: Value,
  ) {}
}

/**
 * Linear / affine resource lifecycle guard (`Effect.guard({ name, oneShotOnly, allowSerialize, onFork, onSuspend, onAbort })`).
 * Protects external or linear resources from silent duplication on multi-shot fork or inconsistent serialization.
 */
export class ResourceGuardObj extends Opaque {
  override readonly tag = "ResourceGuard"
  released = false
  constructor(
    proto: Obj,
    readonly name: string,
    readonly oneShotOnly: boolean,
    readonly allowSerialize: boolean,
    readonly onFork: Callable | undefined,
    readonly onSuspend: Callable | undefined,
    readonly onAbort: Callable | undefined,
  ) {
    super(proto)
  }

  override get describe(): string {
    return `a resource guard (${this.name})`
  }

  override inspect(): string {
    return `ResourceGuard(${JSON.stringify(this.name)}, released=${this.released})`
  }
}

/**
 * First-class delimited microtask sub-scheduler allocated inside a handler world (`Effect.runDelimited`).
 * Because its queue lives inside the handler's allocation world, multi-shot `k.resume` automatically forks
 * every pending microtask and `PromiseObj` inside the delimited region.
 */
export class DelimitedSchedulerObj extends Opaque {
  override readonly tag = "DelimitedScheduler"
  readonly queue: Array<Job> = []
  active = true
  constructor(
    proto: Obj,
    readonly prevDelimited: DelimitedSchedulerObj | undefined,
  ) {
    super(proto)
  }

  override get describe(): string {
    return "a delimited scheduler"
  }

  override inspect(): string {
    return `DelimitedScheduler(pending=${this.queue.length}, active=${this.active})`
  }
}

/**
 * Returns true if the exception-handler entry targeting `targetPc` in `fcode` is a `finally` throw-capture
 * trampoline (vs a user `catch` block), so `ContinuationAbort` runs `finally` while skipping `catch`.
 */
export const isFinallyHandler = (fcode: Code, targetPc: number): boolean => {
  if (fcode.finallyOffsets.length === 0) return false
  const w = fcode.code[targetPc]
  if (w === undefined) return false
  const op = w & 0xff
  const a = (w >>> 8) & 0xff
  const bx = w >>> 16
  if (op !== Op.PUT_LOCAL || a !== PutKind.INIT) return false
  const fin = fcode.finallies
  for (let level = 0; level < fcode.finallyOffsets.length; level++) {
    const offset = fcode.finallyOffsets[level]!
    if (fin[offset + 1] === bx) return true
  }
  return false
}

/**
 * First-class algebraic effect operation descriptor.
 *
 * - Lexical ops (`Effect.op("Choose")`) carry a unique unforgeable `key` (`\0eff:Choose:<id>`) so two modules
 *   cannot accidentally collide or forge each other's capabilities.
 * - Named ops (`Effect.named("AskLLM")`) carry `key === name` so they match host comodels and cross-program
 *   serialized continuations by name.
 *
 * Overrides `toString()` to return `this.key`, so `{ [MyOp](arg, k) { ... } }` works natively in plain JS syntax.
 */
export class EffectOpObj extends Opaque {
  override readonly tag = "EffectOp"
  constructor(
    proto: Obj,
    readonly name: string,
    readonly key: string,
    readonly named: boolean,
  ) {
    super(proto)
  }

  override toString(): string {
    return this.key
  }

  override get describe(): string {
    return `effect op ${this.name}`
  }

  override inspect(): string {
    return this.named ? `EffectOp.named(${JSON.stringify(this.name)})` : `EffectOp(${JSON.stringify(this.name)})`
  }
}

/**
 * Explicit shared mutable cell (`Effect.shared(initial)`).
 * Excluded from transactional multi-shot world cloning so branches can explicitly share state
 * (e.g. a visited set, cache, or best-score tracker) while all other local mutations isolate per branch.
 */
export class SharedCellObj extends Opaque {
  override readonly tag = "SharedCell"
  constructor(
    proto: Obj,
    public value: Value,
  ) {
    super(proto)
  }

  override get describe(): string {
    return "a shared effect cell"
  }

  override inspect(): string {
    return "[SharedCell]"
  }
}

/** Parsed specification of a guest algebraic effect handler. */
export class HandlerSpec {
  constructor(
    readonly clauses: Map<string, Callable>,
    readonly wildcardClause: Callable | undefined,
    readonly returnClause: Callable | undefined,
    readonly throwClause: Callable | undefined,
    readonly shallow: boolean,
    readonly isolate: boolean,
    readonly oneShot: boolean,
  ) {}

  match(opKey: string): { readonly clause: Callable; readonly wildcard: boolean } | undefined {
    const direct = this.clauses.get(opKey)
    if (direct !== undefined) return { clause: direct, wildcard: false }
    if (this.wildcardClause !== undefined) return { clause: this.wildcardClause, wildcard: true }
    return undefined
  }
}

/** Target stored on a `Mode.HANDLE` marker frame. */
export class HandlerTarget {
  constructor(
    readonly spec: HandlerSpec,
    readonly worldId: number,
    readonly parentWorldId: number,
    readonly asyncSettling: Resolving | undefined = undefined,
    readonly asyncInner: PromiseObj | undefined = undefined,
    readonly fromAsyncWake: boolean = false,
  ) {}
}

/** Immutable dynamic handler environment attached to parked `await` reactions so handlers survive `async`/`await`. */
export class HandlerEnv {
  constructor(
    readonly spec: HandlerSpec,
    readonly worldId: number,
    readonly parent: HandlerEnv | undefined,
    readonly asyncSettling: Resolving | undefined,
    readonly asyncInner: PromiseObj | undefined,
  ) {}
}

/** Settling target for an op handler clause invoked from a woken async job. */
export class AsyncOpClauseTarget implements SettlingTarget {
  constructor(
    readonly settling: Resolving,
    readonly innerPromise: PromiseObj,
    readonly continuation: ContinuationObj,
  ) {}

  resolve(value: Value): void {
    // If the handler resumed the continuation and returned the inner promise, keep outer settling open
    // so subsequent awaits/performs or the inner promise's own settlement (with returnClause) complete it.
    if (value === this.innerPromise && this.continuation.used > 0) return
    this.settling.resolve(value)
  }

  reject(reason: unknown): void {
    this.settling.reject(reason)
  }
}

/**
 * First-class, multi-shot, serializable delimited continuation.
 *
 * Captures the stack slice between `Effect.handle` and `Effect.perform` as an immutable template
 * (isolated at capture time), along with the handler specification and the world-parent map needed
 * for transactional heap cloning on each `resume` / `throw`.
 */
export class ContinuationObj extends Opaque {
  override readonly tag = "Continuation"
  used = 0
  aborted = false
  constructor(
    proto: Obj,
    readonly frames: Array<Frame>,
    readonly markerCode: Code,
    readonly markerPc: number,
    readonly markerSp: number,
    readonly spec: HandlerSpec,
    readonly worldId: number,
    readonly worldParents: Array<readonly [number, number]>,
    readonly opName: string,
    readonly asyncSettling: Resolving | undefined = undefined,
    readonly asyncInner: PromiseObj | undefined = undefined,
    readonly guards: Array<ResourceGuardObj> = [],
  ) {
    super(proto)
  }

  override get describe(): string {
    return `a continuation (${this.opName})`
  }

  override inspect(): string {
    return `Continuation(${this.opName}, used=${this.used}, aborted=${this.aborted})`
  }
}

// --- World Ancestry Helpers ---

export const isWorldInSubtree = (
  world: number,
  rootWorld: number,
  parents: ReadonlyMap<number, number>,
): boolean => {
  if (world === 0 || rootWorld === 0) return false
  let cur: number | undefined = world
  while (cur !== undefined && cur !== 0) {
    if (cur === rootWorld) return true
    cur = parents.get(cur)
  }
  return false
}

const collectWorldSubtreeParents = (
  rootWorld: number,
  parents: ReadonlyMap<number, number>,
): Array<readonly [number, number]> => {
  const out: Array<readonly [number, number]> = []
  for (const [child, parent] of parents) {
    if (child === rootWorld || isWorldInSubtree(child, rootWorld, parents)) {
      out.push([child, parent])
    }
  }
  return out
}

// --- Transactional World Graph Cloner ---

/**
 * Clones `frames` and every mutable VM object reachable from `frames` whose allocation `world` is
 * inside `rootWorld`'s subtree, stamping cloned objects with `newWorld` while preserving sharing,
 * cycles, outer-world references, intrinsics, and `SharedCellObj`s.
 */
export const cloneWorldGraph = (
  vm: Vm,
  frames: ReadonlyArray<Frame>,
  rootWorld: number,
  newWorld: number,
  extraParents?: ReadonlyArray<readonly [number, number]>,
  isolate = true,
  keepShared?: ReadonlySet<unknown>,
): Array<Frame> => {
  const parents = new Map<number, number>(vm.worldParents)
  if (extraParents !== undefined) {
    for (const [c, p] of extraParents) {
      if (!parents.has(c)) parents.set(c, p)
    }
  }
  const inWorld = (w: number): boolean => isolate && isWorldInSubtree(w, rootWorld, parents)
  const memo = new Map<unknown, unknown>()

  const prevWorld = setActiveWorld(newWorld)
  try {
    const cloneValue = <T>(val: T): T => {
      if (val === null || val === undefined || typeof val !== "object") return val
      if (keepShared !== undefined && keepShared.has(val)) return val
      const existing = memo.get(val)
      if (existing !== undefined) return existing as T

      if (val instanceof Frame) return cloneFrame(val) as unknown as T
      if (val instanceof Cell) {
        if (!inWorld(val.world)) return val
        const copy = new Cell(HOLE)
        copy.world = newWorld
        memo.set(val, copy)
        copy.v = cloneValue(val.v)
        return copy as unknown as T
      }
      if (val instanceof CustomIter) {
        const copy = new CustomIter(val.iterator, val.next)
        copy.done = val.done
        copy.rawGen = val.rawGen
        memo.set(val, copy)
        ;(copy as { iterator: Obj }).iterator = cloneValue(val.iterator)
        ;(copy as { next: Value }).next = cloneValue(val.next)
        return copy as unknown as T
      }
      if (val instanceof HandlerTarget) {
        if (!inWorld(val.worldId) && val.worldId !== rootWorld) return val
        const subWorld = vm.allocateWorld(newWorld)
        const copy = new HandlerTarget(
          cloneValue(val.spec),
          subWorld,
          newWorld,
          cloneValue(val.asyncSettling),
          cloneValue(val.asyncInner),
          val.fromAsyncWake,
        )
        memo.set(val, copy)
        return copy as unknown as T
      }
      if (val instanceof HandlerSpec) {
        // Clone closures inside clauses if they were allocated inside rootWorld
        const clauses = new Map<string, Callable>()
        const copy = new HandlerSpec(
          clauses,
          undefined,
          undefined,
          undefined,
          val.shallow,
          val.isolate,
          val.oneShot,
        )
        memo.set(val, copy)
        for (const [k, c] of val.clauses) clauses.set(k, cloneValue(c))
        ;(copy as { wildcardClause: Callable | undefined }).wildcardClause = cloneValue(val.wildcardClause)
        ;(copy as { returnClause: Callable | undefined }).returnClause = cloneValue(val.returnClause)
        ;(copy as { throwClause: Callable | undefined }).throwClause = cloneValue(val.throwClause)
        return copy as unknown as T
      }
      if (val instanceof Resolving) {
        if (keepShared !== undefined && keepShared.has(val.promise)) return val
        if (!inWorld(val.promise.world)) return val
        const clonedPromise = cloneValue(val.promise)
        const copy = new Resolving(vm.scheduler, clonedPromise, val.site)
        copy.done = val.done
        memo.set(val, copy)
        return copy as unknown as T
      }
      if (val instanceof OrderedTable) {
        const copy = val.clone(
          (k) => cloneValue(k),
          (v) => cloneValue(v),
        )
        memo.set(val, copy)
        return copy as unknown as T
      }
      if (val instanceof Position) {
        const copy = Object.create(Position.prototype) as Position
        memo.set(val, copy)
        copy.index = val.index
        copy.done = val.done
        const clonedSource = cloneValue(val.source)
        ;(copy as { source: unknown }).source = clonedSource
        ;(copy as { kind: unknown }).kind = val.kind
        ;(copy as { arrays: unknown }).arrays = cloneValue(val.arrays)
        if (clonedSource instanceof MapObj) clonedSource.map.track(copy)
        if (clonedSource instanceof SetObj) clonedSource.set.track(copy)
        return copy as unknown as T
      }
      if (val instanceof Obj) {
        // Never clone intrinsics, shared cells, effect ops, natives, or host namespaces.
        if (
          val.intrinsic !== 0 ||
          val instanceof SharedCellObj ||
          val instanceof EffectOpObj ||
          val instanceof Native ||
          val instanceof HostNamespace
        ) {
          return val
        }
        if (!inWorld(val.world)) return val
        return cloneObj(val) as unknown as T
      }
      if (Array.isArray(val)) {
        const copy: Array<unknown> = new Array(val.length)
        memo.set(val, copy)
        for (let i = 0; i < val.length; i++) {
          if (i in val) copy[i] = cloneValue(val[i])
        }
        return copy as unknown as T
      }
      return val
    }

    const copyObjProps = (src: Obj, dst: Obj): void => {
      dst.extensible = src.extensible
      dst.hasProgramAccessors = src.hasProgramAccessors
      dst.proto = src.proto === null ? null : cloneValue(src.proto)
      dst.world = newWorld
      for (const [k, slot] of src.props) {
        if (slot instanceof StackSlot) {
          const s = new StackSlot(dst as ErrorObj, slot.trace ?? "")
          if (slot.trace === undefined) {
            ;(s as { trace: string | undefined }).trace = undefined
            s.value = cloneValue(slot.value)
          }
          s.writable = slot.writable
          s.enumerable = slot.enumerable
          s.configurable = slot.configurable
          dst.props.set(k, s)
        } else if ("value" in slot) {
          dst.props.set(k, {
            value: cloneValue(slot.value),
            writable: slot.writable,
            enumerable: slot.enumerable,
            configurable: slot.configurable,
          })
        } else {
          dst.props.set(k, {
            get: typeof slot.get === "function" ? slot.get : cloneValue(slot.get),
            set: typeof slot.set === "function" ? slot.set : cloneValue(slot.set),
            enumerable: slot.enumerable,
            configurable: slot.configurable,
          })
        }
      }
    }

    const cloneObj = (obj: Obj): Obj => {
      const baseProto = obj.proto ?? vm.ctx.builtins.Object
      if (obj instanceof Arr) {
        const items: Array<Value> = new Array(obj.items.length)
        const copy = new Arr(baseProto, items)
        memo.set(obj, copy)
        for (let i = 0; i < obj.items.length; i++) {
          if (i in obj.items) items[i] = cloneValue(obj.items[i])
        }
        copy.elements = { ...obj.elements }
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof Fn) {
        const copy = Object.create(Fn.prototype) as Fn
        memo.set(obj, copy)
        ;(copy as unknown as { props: Map<string | symbol, Slot> }).props = new Map()
        ;(copy as { intrinsic: number }).intrinsic = 0
        ;(copy as { code: Code }).code = obj.code
        ;(copy as { length: number }).length = obj.length
        ;(copy as { cells: ReadonlyArray<Cell> }).cells =
          obj.cells.length === 0 ? EMPTY_CELLS : obj.cells.map((c) => cloneValue(c))
        copy.home = obj.home === undefined ? undefined : cloneValue(obj.home)
        copy.klass = obj.klass
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof BoundFn) {
        const copy = Object.create(BoundFn.prototype) as BoundFn
        memo.set(obj, copy)
        ;(copy as unknown as { props: Map<string | symbol, Slot> }).props = new Map()
        ;(copy as { intrinsic: number }).intrinsic = 0
        ;(copy as { length: number }).length = obj.length
        ;(copy as { target: Callable }).target = cloneValue(obj.target)
        ;(copy as { boundThis: Value }).boundThis = cloneValue(obj.boundThis)
        ;(copy as unknown as { boundArgs: ReadonlyArray<Value> }).boundArgs = obj.boundArgs.map((a) => cloneValue(a))
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof MapObj) {
        const copy = new MapObj(baseProto)
        memo.set(obj, copy)
        ;(copy as { map: OrderedTable }).map = cloneValue(obj.map)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof SetObj) {
        const copy = new SetObj(baseProto)
        memo.set(obj, copy)
        ;(copy as { set: OrderedTable }).set = cloneValue(obj.set)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof PromiseObj) {
        const copy = new PromiseObj(baseProto, vm.scheduler.nextID++)
        memo.set(obj, copy)
        copy.state = obj.state
        copy.result = cloneValue(obj.result)
        copy.handled = obj.handled
        copy.reactions = obj.reactions.map((r) => cloneReaction(r))
        if (copy.state === "pending") vm.scheduler.pending++
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof GeneratorObj) {
        const copy = new GeneratorObj(baseProto, obj.asynchronous)
        memo.set(obj, copy)
        copy.state = obj.state
        copy.frame = obj.frame === undefined ? undefined : cloneValue(obj.frame)
        for (const item of obj.queue) {
          copy.queue.push({
            request: { kind: item.request.kind, value: cloneValue(item.request.value) },
            resolving: cloneValue(item.resolving),
          })
        }
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof DateObj) {
        const copy = new DateObj(baseProto, obj.time)
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof RegExpObj) {
        const copy = new RegExpObj(baseProto, obj.source, obj.flags)
        memo.set(obj, copy)
        copy.lastIndex = obj.lastIndex
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof ArrayBufferObj) {
        const copy = new ArrayBufferObj(baseProto, obj.data.slice(0))
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof Bytes) {
        let copy: Bytes
        if (obj.buffer !== undefined) {
          const clonedBuf = cloneValue(obj.buffer)
          copy = new Bytes(
            baseProto,
            new Uint8Array(clonedBuf.data, obj.bytes.byteOffset, obj.bytes.byteLength),
            clonedBuf,
          )
        } else {
          copy = new Bytes(baseProto, obj.bytes.slice())
        }
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof ErrorObj) {
        const copy = new ErrorObj(baseProto)
        copy.failure = obj.failure
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof IteratorObj) {
        const copy = new IteratorObj(baseProto, cloneValue(obj.cursor))
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof Arguments) {
        const copy = new Arguments(baseProto, [])
        memo.set(obj, copy)
        copy.props.clear()
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof Resolver) {
        const copy = new Resolver(baseProto, "", cloneValue(obj.resolving), obj.kind)
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof DelimitedSchedulerObj) {
        const copy = new DelimitedSchedulerObj(baseProto, obj.prevDelimited)
        copy.active = obj.active
        memo.set(obj, copy)
        for (const job of obj.queue) {
          copy.queue.push(cloneJob(job))
        }
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof ResourceGuardObj) {
        const copy = new ResourceGuardObj(
          baseProto,
          obj.name,
          obj.oneShotOnly,
          obj.allowSerialize,
          cloneValue(obj.onFork),
          cloneValue(obj.onSuspend),
          cloneValue(obj.onAbort),
        )
        copy.released = obj.released
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof ContinuationObj) {
        const copy = new ContinuationObj(
          baseProto,
          obj.frames.map((f) => cloneValue(f)),
          obj.markerCode,
          obj.markerPc,
          obj.markerSp,
          cloneValue(obj.spec),
          obj.worldId,
          [...obj.worldParents],
          obj.opName,
          cloneValue(obj.asyncSettling),
          cloneValue(obj.asyncInner),
          obj.guards.map((g) => cloneValue(g)),
        )
        copy.used = obj.used
        copy.aborted = obj.aborted
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      // Plain Obj fallback
      const copy = new Obj(obj.proto)
      memo.set(obj, copy)
      copyObjProps(obj, copy)
      return copy
    }

    const cloneCombination = (c: Combination): Combination => {
      const existing = memo.get(c)
      if (existing !== undefined) return existing as Combination
      const copy: Combination = {
        name: c.name,
        made: cloneValue(c.made),
        values: c.values.map((v) => cloneValue(v)),
        reasons: c.reasons.map((r) => cloneValue(r)),
        remaining: c.remaining,
        attached: [],
      }
      memo.set(c, copy)
      for (const [p, r] of c.attached) {
        copy.attached.push([cloneValue(p), cloneReaction(r)])
      }
      return copy
    }

    const cloneReaction = (r: Reaction): Reaction => {
      const existing = memo.get(r)
      if (existing !== undefined) return existing as Reaction
      let copy: Reaction
      switch (r.kind) {
        case "await":
          copy = {
            kind: "await",
            frames: r.frames.map((f) => cloneValue(f)),
            ...(r.handlerEnv !== undefined ? { handlerEnv: r.handlerEnv } : {}),
          }
          break
        case "settle":
          copy = { kind: "settle", target: cloneValue(r.target) }
          break
        case "handler":
          copy = {
            kind: "handler",
            onFulfilled: cloneValue(r.onFulfilled),
            onRejected: cloneValue(r.onRejected),
            derived: cloneValue(r.derived),
          }
          break
        case "combinator":
          copy = {
            kind: "combinator",
            combination: cloneCombination(r.combination),
            index: r.index,
            called: r.called,
          }
          break
        case "finally":
          copy = {
            kind: "finally",
            cleanup: cloneValue(r.cleanup),
            target: cloneValue(r.target),
            site: r.site,
          }
          break
        case "finallyCleaned":
          copy = { kind: "finallyCleaned", target: cloneValue(r.target) }
          break
        case "finallyOutcome":
          copy = {
            kind: "finallyOutcome",
            target: cloneValue(r.target),
            outcome: r.outcome.ok
              ? { ok: true, value: cloneValue(r.outcome.value) }
              : { ok: false, error: cloneValue(r.outcome.error) },
          }
          break
        default:
          copy = r
          break
      }
      memo.set(r, copy)
      return copy
    }

    const cloneJob = (job: Job): Job => {
      switch (job.kind) {
        case "reaction":
          return {
            kind: "reaction",
            reaction: cloneReaction(job.reaction),
            settled: job.settled.ok
              ? { ok: true, value: cloneValue(job.settled.value) }
              : { ok: false, error: cloneValue(job.settled.error) },
          }
        case "thenable":
          return {
            kind: "thenable",
            promise: cloneValue(job.promise),
            thenable: cloneValue(job.thenable),
            then: cloneValue(job.then),
          }
        case "thenable-get":
          return {
            kind: "thenable-get",
            promise: cloneValue(job.promise),
            thenable: cloneValue(job.thenable),
          }
      }
    }

    const cloneFrame = (frame: Frame): Frame => {
      const size = frame.code.locals + frame.code.maxStack
      const regs = new Array<unknown>(size)
      for (let i = frame.sp; i < size; i++) regs[i] = HOLE
      const copy = new Frame(frame.code, regs)
      memo.set(frame, copy)
      copy.fn = frame.fn === null ? null : cloneValue(frame.fn)
      copy.cells =
        copy.fn !== null
          ? copy.fn.cells
          : frame.cells.length === 0
            ? EMPTY_CELLS
            : frame.cells.map((c) => cloneValue(c))
      copy.pc = frame.pc
      copy.sp = frame.sp
      for (let i = 0; i < frame.sp; i++) regs[i] = cloneValue(frame.regs[i])
      copy.thisValue = cloneValue(frame.thisValue)
      copy.args = frame.args === undefined ? undefined : frame.args.map((a) => cloneValue(a))
      copy.mode = frame.mode
      copy.target = cloneValue(frame.target)
      copy.answer = cloneValue(frame.answer)
      copy.origin = frame.origin
      copy.counted = frame.counted
      return copy
    }

    return frames.map((f) => cloneFrame(f))
  } finally {
    setActiveWorld(prevWorld)
  }
}

// --- Active Handler Stack / Async Scope Helpers ---

/** Collects the active `Mode.HANDLE` frames below `endExclusive` as an immutable `HandlerEnv` chain. */
export const captureHandlerEnv = (vm: Vm, endExclusive: number): HandlerEnv | undefined => {
  let env: HandlerEnv | undefined = undefined
  for (let i = 0; i < endExclusive; i++) {
    const f = vm.frames[i]!
    if (f.mode === Mode.HANDLE) {
      const t = f.target as HandlerTarget
      env = new HandlerEnv(t.spec, t.worldId, env, t.asyncSettling, t.asyncInner)
    }
  }
  return env
}

/** Re-installs `HandlerEnv` marker frames onto `vm.frames` when an `await` reaction wakes up. */
export const restoreHandlerEnvOnWake = (vm: Vm, env: HandlerEnv): void => {
  const chain: Array<HandlerEnv> = []
  let cur: HandlerEnv | undefined = env
  while (cur !== undefined) {
    chain.push(cur)
    cur = cur.parent
  }
  chain.reverse()
  const markerCode = internalCode("$vmHandleMarker")
  const markerReturnPc = findMarkerReturnPc(markerCode)
  for (const item of chain) {
    const prevWorld = vm.activeWorld
    const target = new HandlerTarget(item.spec, item.worldId, prevWorld, item.asyncSettling, item.asyncInner, true)
    const f = vm.pushInternal(markerCode, [undefined], undefined, Mode.HANDLE, target)
    f.pc = markerReturnPc
    f.sp = markerCode.locals
    f.regs[f.sp++] = undefined
    vm.setWorld(item.worldId)
  }
}

const findMarkerReturnPc = (code: Code): number => {
  const words = code.code
  for (let i = 0; i < words.length; i++) {
    if ((words[i]! & 0xff) === Op.RETURN) return i
  }
  return words.length - 1
}

// --- Parsing Handler Specifications ---

const parseHandlerSpec = (handlersVal: Value, optionsVal: Value): HandlerSpec => {
  if (!(handlersVal instanceof Obj)) {
    throw typeError("Effect.handle expects a handler object or Map as its second argument.")
  }
  const clauses = new Map<string, Callable>()
  let wildcardClause: Callable | undefined
  let returnClause: Callable | undefined
  let throwClause: Callable | undefined

  if (handlersVal instanceof MapObj) {
    for (let i = 0; i < handlersVal.map.keys.length; i++) {
      const k = handlersVal.map.keys[i]
      if (k === deleted) continue
      const v = handlersVal.map.values[i] as Value
      if (!(v instanceof Callable)) {
        throw typeError("Effect handler clause must be a function.")
      }
      if (k instanceof EffectOpObj) {
        clauses.set(k.key, v)
      } else if (typeof k === "string") {
        if (k === "return") returnClause = v
        else if (k === "throw") throwClause = v
        else if (k === WILDCARD_KEY) wildcardClause = v
        else clauses.set(k, v)
      } else {
        throw typeError("Effect handler Map keys must be EffectOp values or strings.")
      }
    }
  } else {
    for (const k of keys(handlersVal)) {
      const v = get(handlersVal, k)
      if (v === undefined) continue
      if (!(v instanceof Callable)) {
        throw typeError(`Effect handler clause '${String(k)}' must be a function.`)
      }
      if (k === "return") returnClause = v
      else if (k === "throw") throwClause = v
      else if (k === WILDCARD_KEY) wildcardClause = v
      else clauses.set(String(k), v)
    }
  }

  let shallow = false
  let isolate = true
  let oneShot = false
  if (optionsVal instanceof Obj) {
    const sh = get(optionsVal, "shallow")
    if (sh !== undefined) shallow = Boolean(sh)
    const iso = get(optionsVal, "isolate")
    if (iso !== undefined) isolate = Boolean(iso)
    const os = get(optionsVal, "oneShot")
    if (os !== undefined) oneShot = Boolean(os)
  }

  return new HandlerSpec(clauses, wildcardClause, returnClause, throwClause, shallow, isolate, oneShot)
}

const resolveOpArg = (opVal: Value): { readonly key: string; readonly name: string; readonly named: boolean; readonly obj: EffectOpObj | undefined } => {
  if (opVal instanceof EffectOpObj) {
    return { key: opVal.key, name: opVal.name, named: opVal.named, obj: opVal }
  }
  if (typeof opVal === "string") {
    return { key: opVal, name: opVal, named: true, obj: undefined }
  }
  throw typeError("Effect.perform expects an EffectOp or operation name string.")
}

// --- Core VM Operations ---

const isAsyncFn = (v: Value): boolean =>
  v instanceof Fn && (v.code.flags & CodeFlags.ASYNC) !== 0 && (v.code.flags & CodeFlags.GENERATOR) === 0

/** Handles `Push` kinds for `Effect.*` built-ins from `Vm.settleNativeResult`. */
export const handleEffectPush = (
  vm: Vm,
  callerFrame: Frame,
  kindName: string,
  slots: Array<unknown>,
  site: AstNode | undefined,
): number | undefined => {
  switch (kindName) {
    case "Effect.op": {
      const name = slots[0] as string
      const named = slots[1] as boolean
      const key = named ? name : `\0eff:${name}:${++vm.effectOpCounter}`
      callerFrame.regs[callerFrame.sp++] = new EffectOpObj(vm.ctx.builtins.EffectOp, name, key, named)
      return 0
    }
    case "Effect.handle": {
      const bodyFn = slots[0] as Value
      const handlersVal = slots[1] as Value
      const optionsVal = slots[2] as Value
      if (!(bodyFn instanceof Callable)) {
        throw typeError("Effect.handle expects a function as its first argument.", site)
      }
      const spec = parseHandlerSpec(handlersVal, optionsVal)
      const parentWorld = vm.activeWorld
      const worldId = vm.allocateWorld(parentWorld)
      const asyncSettling = isAsyncFn(bodyFn) ? capability(vm.ctx, site) : undefined
      const target = new HandlerTarget(spec, worldId, parentWorld, asyncSettling)
      vm.setWorld(worldId)
      vm.pushInternal(internalCode("$vmHandleMarker"), [bodyFn], site ?? callerFrame.origin, Mode.HANDLE, target)
      return 1
    }
    case "Effect.perform": {
      const opVal = slots[0] as Value
      const arg = slots[1] as Value
      return execPerform(vm, callerFrame, opVal, arg, site)
    }
    case "Effect.resume": {
      const k = slots[0] as ContinuationObj
      const val = slots[1] as Value
      const shallowOverride = slots[2] as boolean
      const skipHooks = Boolean(slots[3])
      return execResumeContinuation(vm, callerFrame, k, val, shallowOverride, false, skipHooks, site)
    }
    case "Effect.throw": {
      const k = slots[0] as ContinuationObj
      const errVal = slots[1] as Value
      return execResumeContinuation(vm, callerFrame, k, errVal, false, true, false, site)
    }
    case "Effect.abort": {
      const k = slots[0] as ContinuationObj
      const reason = slots[1] as Value
      return execAbortContinuation(vm, callerFrame, k, reason, site)
    }
    case "Effect.guard": {
      const opts = slots[0] as Value
      const name = opts instanceof Obj && typeof get(opts, "name") === "string" ? (get(opts, "name") as string) : "resource"
      const oneShotOnly = opts instanceof Obj ? Boolean(get(opts, "oneShotOnly")) : false
      const allowSerializeRaw = opts instanceof Obj ? get(opts, "allowSerialize") : undefined
      const allowSerialize = allowSerializeRaw === undefined ? !oneShotOnly : Boolean(allowSerializeRaw)
      const getHook = (key: string): Callable | undefined => {
        if (!(opts instanceof Obj)) return undefined
        const v = get(opts, key)
        if (v === undefined || v === null) return undefined
        if (!(v instanceof Callable)) throw typeError(`Effect.guard '${key}' hook must be a function.`, site)
        return v
      }
      const guard = new ResourceGuardObj(
        vm.ctx.builtins.ResourceGuard,
        name,
        oneShotOnly,
        allowSerialize,
        getHook("onFork"),
        getHook("onSuspend"),
        getHook("onAbort"),
      )
      const list = vm.worldGuards.get(vm.activeWorld)
      if (list !== undefined) list.push(guard)
      else vm.worldGuards.set(vm.activeWorld, [guard])
      callerFrame.regs[callerFrame.sp++] = guard
      return 0
    }
    case "Effect.clone": {
      const k = slots[0] as ContinuationObj
      if (k.aborted) throw typeError(`Cannot clone aborted continuation for '${k.opName}'.`, site)
      const newWorld = vm.allocateWorld(vm.activeWorld)
      const clonedFrames = cloneWorldGraph(vm, k.frames, k.worldId, newWorld, k.worldParents, k.spec.isolate)
      const cloned = new ContinuationObj(
        vm.ctx.builtins.Continuation,
        clonedFrames,
        k.markerCode,
        k.markerPc,
        k.markerSp,
        k.spec,
        newWorld,
        collectWorldSubtreeParents(newWorld, vm.worldParents),
        k.opName,
        k.asyncSettling,
        k.asyncInner,
        [...k.guards],
      )
      callerFrame.regs[callerFrame.sp++] = cloned
      return 0
    }
    case "Effect.serialize": {
      const k = slots[0] as Value
      const skipHooks = Boolean(slots[1])
      if (!(k instanceof ContinuationObj)) {
        throw typeError("Effect.serialize expects a Continuation.", site)
      }
      if (k.aborted) {
        throw typeError(`Cannot serialize aborted continuation for '${k.opName}'.`, site)
      }
      if (!skipHooks) {
        const suspendHooks: Array<Callable> = []
        for (const g of k.guards) {
          if (g.released) continue
          if (!g.allowSerialize && g.onSuspend === undefined) {
            throw typeError(`Resource '${g.name}' does not allow serialization.`, site)
          }
          if (g.onSuspend !== undefined) suspendHooks.push(g.onSuspend)
        }
        if (suspendHooks.length > 0) {
          const info = new Obj(vm.ctx.builtins.Object)
          define(info, "op", k.opName)
          vm.pushInternal(
            internalCode("$vmSuspendSerialize"),
            [new Arr(vm.ctx.builtins.Array, suspendHooks), info, k],
            site ?? callerFrame.origin,
            Mode.CALLER,
          )
          return 1
        }
      }
      const bytes = serializeContinuation(vm, k)
      const buf = new ArrayBufferObj(vm.ctx.builtins.ArrayBuffer, bytes.buffer as ArrayBuffer)
      const out = new Bytes(vm.ctx.builtins.Uint8Array, bytes, buf)
      callerFrame.regs[callerFrame.sp++] = out
      return 0
    }
    case "Effect.deserialize": {
      const input = slots[0] as Value
      if (!(input instanceof Bytes)) {
        throw typeError("Effect.deserialize expects a Uint8Array produced by Effect.serialize.", site)
      }
      const k = deserializeContinuation(vm, input.bytes)
      callerFrame.regs[callerFrame.sp++] = k
      return 0
    }
    case "Effect.delimitedRun": {
      const asyncFn = slots[0] as Value
      if (!(asyncFn instanceof Callable)) {
        throw typeError("Effect.runDelimited expects a function as its first argument.", site)
      }
      vm.pushInternal(internalCode("$vmRunDelimited"), [asyncFn], site ?? callerFrame.origin, Mode.CALLER)
      return 1
    }
    case "Effect.delimitedStart": {
      const sched = new DelimitedSchedulerObj(vm.ctx.builtins.DelimitedScheduler, vm.scheduler.activeDelimited)
      vm.scheduler.activeDelimited = sched
      callerFrame.regs[callerFrame.sp++] = sched
      return 0
    }
    case "Effect.delimitedStep": {
      const sched = slots[0] as DelimitedSchedulerObj
      const rawIdx = slots[1] as Value
      const idx = typeof rawIdx === "number" && Number.isInteger(rawIdx) ? rawIdx : 0
      if (idx < 0 || idx >= sched.queue.length) {
        throw rangeError(`Delimited scheduler index ${idx} out of range (0..${sched.queue.length - 1}).`, site)
      }
      vm.scheduler.activeDelimited = sched
      const job = sched.queue.splice(idx, 1)[0]!
      callerFrame.regs[callerFrame.sp++] = undefined
      callerFrame.pc++
      vm.scheduler.beginJob(job)
      return 1
    }
    case "Effect.delimitedFinish": {
      const sched = slots[0] as DelimitedSchedulerObj
      const promise = slots[1] as Value
      if (!(promise instanceof PromiseObj)) {
        callerFrame.regs[callerFrame.sp++] = promise
        return 0
      }
      if (promise.state === "fulfilled") {
        callerFrame.regs[callerFrame.sp++] = promise.result as Value
        return 0
      }
      if (promise.state === "rejected") {
        throw promise.result
      }
      throw new PendingThrow(
        "Error",
        `Delimited async computation did not settle (${sched.queue.length} pending jobs remaining).`,
        site,
      )
    }
    case "Effect.delimitedClose": {
      const sched = slots[0] as DelimitedSchedulerObj
      sched.active = false
      if (vm.scheduler.activeDelimited === sched) {
        vm.scheduler.activeDelimited = sched.prevDelimited
      }
      callerFrame.regs[callerFrame.sp++] = undefined
      return 0
    }
    default:
      return undefined
  }
}

const execPerform = (
  vm: Vm,
  callerFrame: Frame,
  opVal: Value,
  arg: Value,
  site: AstNode | undefined,
): number => {
  const op = resolveOpArg(opVal)

  // Search down the active stack for the nearest enclosing Mode.HANDLE that matches `op`.
  let hIdx = -1
  let matched: { readonly clause: Callable; readonly wildcard: boolean } | undefined
  for (let i = vm.frames.length - 1; i >= 0; i--) {
    const f = vm.frames[i]!
    if (f.mode === Mode.HANDLE) {
      const target = f.target as HandlerTarget
      const m = target.spec.match(op.key)
      if (m !== undefined) {
        hIdx = i
        matched = m
        break
      }
    }
  }

  // No guest handler found: check full Host.effect continuation handlers first, then tail-resumptive host comodels!
  if (hIdx < 0) {
    if (op.named) {
      const fullHostHandler = vm.ctx.hostEffectHandlers.get(op.name)
      if (fullHostHandler !== undefined) {
        // Cross `arg` to the host cleanly via ctx.hosts.toHost (or plain JSON), then yield `Stop { kind: "hostEffect" }`.
        const crossed =
          vm.ctx.hosts !== undefined ? vm.ctx.hosts.toHost([arg], `effect:${op.name}`, [], undefined)[0] : arg
        vm.pendingHostEffect = {
          opName: op.name,
          arg: crossed,
          handler: fullHostHandler,
          site,
        }
        return 2
      }
      const hostEffect = vm.ctx.hostEffects.get(op.name)
      if (hostEffect !== undefined) {
        return vm.invokeHostEffect(callerFrame, hostEffect, [arg], op.name, site)
      }
    }
    const err = createErrorValue(vm.ctx.builtins.Error, `Unhandled effect: ${op.name}`)
    define(err, "name", "UnhandledEffectError", hidden)
    define(err, "effect", op.name, hidden)
    throw new Throw(err)
  }

  const markerFrame = vm.frames[hIdx]!
  const target = markerFrame.target as HandlerTarget

  // Collect all active resource guards inside this handler's world subtree.
  const activeGuards: Array<ResourceGuardObj> = []
  for (const [w, guards] of vm.worldGuards) {
    if (isWorldInSubtree(w, target.worldId, vm.worldParents)) {
      for (const g of guards) {
        if (!g.released) activeGuards.push(g)
      }
    }
  }

  // Splice the delimited continuation frames above the marker frame.
  const rawSlice = vm.frames.splice(hIdx + 1)
  for (const f of rawSlice) {
    if (f.counted) vm.depth--
  }

  // Pop the marker frame itself so the handler clause executes in the enclosing handler's dynamic scope.
  vm.frames.pop()
  if (markerFrame.counted) vm.depth--
  vm.setWorld(target.parentWorldId)

  // Snapshot the slice into an immutable template world so the ContinuationObj is pure & safe for multi-shot.
  const templateWorld = vm.allocateWorld(target.parentWorldId)
  const keepShared =
    target.asyncInner !== undefined || target.asyncSettling !== undefined
      ? new Set<unknown>([target.asyncInner, target.asyncSettling])
      : undefined
  const snapshotFrames = cloneWorldGraph(
    vm,
    rawSlice,
    target.worldId,
    templateWorld,
    undefined,
    target.spec.isolate,
    keepShared,
  )
  const worldParents = collectWorldSubtreeParents(templateWorld, vm.worldParents)

  const continuation = new ContinuationObj(
    vm.ctx.builtins.Continuation,
    snapshotFrames,
    markerFrame.code,
    target.fromAsyncWake ? findMarkerReturnPc(markerFrame.code) - 1 : markerFrame.pc,
    target.fromAsyncWake ? markerFrame.code.locals : markerFrame.sp,
    target.spec,
    templateWorld,
    worldParents,
    op.name,
    target.asyncSettling,
    target.asyncInner,
    activeGuards,
  )

  // Invoke the handler clause in the enclosing scope.
  // For wildcard handlers, pass (arg, k, opName). For direct op handlers, pass (arg, k).
  const clauseArgs: Array<Value> = matched!.wildcard ? [arg, continuation, op.obj ?? op.name] : [arg, continuation]

  // If this Mode.HANDLE was re-installed on a woken async job, settle the outer async promise with the clause result.
  if (target.fromAsyncWake && target.asyncSettling !== undefined && target.asyncInner !== undefined) {
    const settleTarget = new AsyncOpClauseTarget(target.asyncSettling, target.asyncInner, continuation)
    vm.scheduler.enterSettlingCall(
      undefined,
      matched!.clause,
      undefined,
      clauseArgs,
      Mode.SETTLE,
      settleTarget,
      undefined,
      site,
    )
    return 1
  }

  // Standard synchronous/nested case: caller of `Effect.handle` is now at top of `vm.frames` (at its Op.CALL).
  if (clauseArgs.length === 2) {
    vm.pushInternal(internalCode("$vmHandleCall2"), [matched!.clause, clauseArgs[0], clauseArgs[1]], site, Mode.CALLER)
  } else {
    vm.pushInternal(
      internalCode("$vmSettleCall"),
      [matched!.clause, undefined, new Arr(vm.ctx.builtins.Array, clauseArgs)],
      site,
      Mode.CALLER,
    )
  }
  return 1
}

const execResumeContinuation = (
  vm: Vm,
  callerFrame: Frame,
  k: ContinuationObj,
  val: Value,
  shallowOverride: boolean,
  asThrow: boolean,
  skipHooks: boolean,
  site: AstNode | undefined,
): number => {
  if (k.aborted) {
    throw typeError(`Continuation for effect '${k.opName}' has been aborted and cannot be resumed.`, site)
  }
  if (k.spec.oneShot && k.used > 0) {
    throw typeError(`Continuation for effect '${k.opName}' is one-shot and has already been resumed.`, site)
  }
  // Enforce linear/affine resource guards when forking (2nd+ shot)!
  if (!skipHooks && k.used > 0 && k.guards.length > 0) {
    const forkHooks: Array<Callable> = []
    for (const g of k.guards) {
      if (g.released) continue
      if (g.oneShotOnly && g.onFork === undefined) {
        throw typeError(
          `Resource '${g.name}' is one-shot only and cannot be forked across multi-shot resumption.`,
          site,
        )
      }
      if (g.onFork !== undefined) forkHooks.push(g.onFork)
    }
    if (forkHooks.length > 0) {
      const info = new Obj(vm.ctx.builtins.Object)
      define(info, "op", k.opName)
      define(info, "shot", k.used + 1)
      vm.pushInternal(
        internalCode("$vmForkResume"),
        [new Arr(vm.ctx.builtins.Array, forkHooks), info, k, val, shallowOverride],
        site ?? callerFrame.origin,
        Mode.CALLER,
      )
      return 1
    }
  }
  if (vm.depth + k.frames.length > MAX_CALL_DEPTH) {
    throw rangeError("Maximum call stack size exceeded", site)
  }
  k.used++

  const parentWorld = vm.activeWorld
  const branchWorld = vm.allocateWorld(parentWorld)
  const keepShared =
    k.asyncInner !== undefined || k.asyncSettling !== undefined
      ? new Set<unknown>([k.asyncInner, k.asyncSettling])
      : undefined
  const clonedSlice = cloneWorldGraph(
    vm,
    k.frames,
    k.worldId,
    branchWorld,
    k.worldParents,
    k.spec.isolate,
    keepShared,
  )
  // For an async continuation, ensure the resumed root async frame hands `asyncInner` back to the marker frame.
  if (k.asyncInner !== undefined && clonedSlice.length > 0 && clonedSlice[0]!.mode === Mode.ASYNC) {
    clonedSlice[0]!.answer = k.asyncInner
  }

  // Shallow handler (or resumeShallow): keep return/throw clauses, strip op clauses so ops bubble outward.
  const activeSpec =
    shallowOverride || k.spec.shallow
      ? new HandlerSpec(
          new Map(),
          undefined,
          k.spec.returnClause,
          k.spec.throwClause,
          true,
          k.spec.isolate,
          k.spec.oneShot,
        )
      : k.spec

  const target = new HandlerTarget(activeSpec, branchWorld, parentWorld, k.asyncSettling, k.asyncInner, false)
  const marker = vm.pushInternal(k.markerCode, [undefined], site ?? callerFrame.origin, Mode.HANDLE, target)
  marker.pc = k.markerPc
  marker.sp = k.markerSp
  vm.setWorld(branchWorld)

  for (const f of clonedSlice) {
    if (f.counted) vm.depth++
    vm.frames.push(f)
  }

  const top = clonedSlice[clonedSlice.length - 1]!
  if (asThrow) {
    // Keep `top.pc` at the `perform` call site and unwind with `Throw(val)`.
    vm.unwind(new Throw(val))
    return 1
  }

  // Deliver resumed value as the return value of `Effect.perform(...)` and advance past its `Op.CALL`.
  top.regs[top.sp++] = val
  top.pc++
  return 1
}

/**
 * Aborts a suspended continuation `k`: marks it aborted, unwinds every pending `finally` block along `k`'s
 * call stack (skipping user `catch` blocks), and invokes any registered resource `onAbort` hooks.
 */
const execAbortContinuation = (
  vm: Vm,
  callerFrame: Frame,
  k: ContinuationObj,
  reason: Value,
  site: AstNode | undefined,
): number => {
  if (k.aborted) {
    callerFrame.regs[callerFrame.sp++] = undefined
    return 0
  }
  k.aborted = true

  const abortHooks: Array<Callable> = []
  for (const g of k.guards) {
    if (!g.released) {
      g.released = true
      if (g.onAbort !== undefined) abortHooks.push(g.onAbort)
    }
  }

  const parentWorld = vm.activeWorld
  const abortWorld = vm.allocateWorld(parentWorld)
  const clonedSlice = cloneWorldGraph(vm, k.frames, k.worldId, abortWorld, k.worldParents, k.spec.isolate)

  const barrier = new AbortBarrierTarget(parentWorld, abortHooks, reason)
  const marker = vm.pushInternal(k.markerCode, [undefined], site ?? callerFrame.origin, Mode.ABORT_BARRIER, barrier)
  marker.pc = findMarkerReturnPc(k.markerCode)
  marker.sp = k.markerCode.locals
  vm.setWorld(abortWorld)

  for (const f of clonedSlice) {
    if (f.counted) vm.depth++
    vm.frames.push(f)
  }

  // Trigger finally-only unwinding from the suspended perform call site up to `Mode.ABORT_BARRIER`.
  vm.unwind(new ContinuationAbort(reason))
  return 1
}

/** Called from `Vm.unwind` when a `ContinuationAbort` (or error inside a finally block) reaches `Mode.ABORT_BARRIER`. */
export const handleAbortBarrierUnwind = (vm: Vm, frame: Frame, error: unknown): boolean => {
  const barrier = frame.target as AbortBarrierTarget
  vm.setWorld(barrier.parentWorldId)
  vm.release(frame)

  // If a `finally` block itself threw a real user error (not ContinuationAbort), let that error propagate!
  if (!(error instanceof ContinuationAbort)) {
    return false
  }

  // Run any registered resource `onAbort` hooks in guest bytecode before returning `undefined` to `k.abort()`'s caller.
  if (barrier.onAbortHooks.length > 0) {
    vm.pushInternal(
      internalCode("$vmRunGuards"),
      [new Arr(vm.ctx.builtins.Array, barrier.onAbortHooks), barrier.reason],
      frame.origin,
      Mode.CALLER,
    )
    return true
  }

  const caller = vm.frames[vm.frames.length - 1]
  if (caller !== undefined) {
    caller.regs[caller.sp++] = undefined
    caller.pc++
    return true
  }
  return false
}

/** Called from `Vm.execReturnSlow` when a `Mode.HANDLE` marker frame finishes normally with value `v`. */
export const handleEffectReturn = (vm: Vm, frame: Frame, v: Value): boolean => {
  const target = frame.target as HandlerTarget
  vm.frames.pop()
  vm.release(frame)
  vm.setWorld(target.parentWorldId)

  // Woken async handler frame: inner async frame already settled its promise; nothing to deliver to a caller.
  if (target.fromAsyncWake) {
    return vm.frames.length > 0
  }

  // Async `bodyFn` returned its inner `PromiseObj`: wire its settlement through returnClause/throwClause to outer promise.
  if (target.asyncSettling !== undefined && v instanceof PromiseObj) {
    // If this marker came from resuming an already-wired async continuation, pass `asyncInner` back without re-wiring.
    if (target.asyncInner !== undefined && v === target.asyncInner) {
      const caller = vm.frames[vm.frames.length - 1]
      if (caller !== undefined) {
        caller.regs[caller.sp++] = v
        caller.pc++
        return true
      }
      return false
    }
    const outer = target.asyncSettling
    const spec = target.spec
    const inner = v
    // Attach completion forwarding from `inner` -> `outer` (applying returnClause/throwClause if present).
    if (spec.returnClause !== undefined || spec.throwClause !== undefined) {
      vm.scheduler.then(inner, {
        kind: "handler",
        onFulfilled: spec.returnClause,
        onRejected: spec.throwClause,
        derived: outer,
      })
    } else {
      vm.scheduler.then(inner, { kind: "settle", target: outer })
    }
    // Also record `inner` on any parked `await` reaction that referenced `outer`!
    for (const parked of vm.scheduler.parked.values()) {
      for (const r of parked.promise.reactions) {
        if (r.kind === "await" && r.handlerEnv !== undefined) {
          patchEnvInner(r.handlerEnv, outer, inner)
        }
      }
    }
    const caller = vm.frames[vm.frames.length - 1]
    if (caller !== undefined) {
      caller.regs[caller.sp++] = outer.promise
      caller.pc++
      return true
    }
    return false
  }

  // Synchronous normal completion: run `returnClause(v)` if present, else pass `v` directly to caller.
  if (target.spec.returnClause !== undefined) {
    vm.pushInternal(internalCode("$vmHandleCall1"), [target.spec.returnClause, v], frame.origin, Mode.CALLER)
    return true
  }

  const caller = vm.frames[vm.frames.length - 1]
  if (caller !== undefined) {
    caller.regs[caller.sp++] = v
    caller.pc++
    return true
  }
  return false
}

const patchEnvInner = (env: HandlerEnv, outer: Resolving, inner: PromiseObj): void => {
  let cur: HandlerEnv | undefined = env
  while (cur !== undefined) {
    if (cur.asyncSettling === outer && cur.asyncInner === undefined) {
      ;(cur as { asyncInner: PromiseObj | undefined }).asyncInner = inner
    }
    cur = cur.parent
  }
}

/** Called from `Vm.unwind` when an uncaught error reaches a `Mode.HANDLE` marker frame. */
export const handleEffectUnwind = (vm: Vm, frame: Frame, error: unknown, interrupted: boolean): boolean => {
  const target = frame.target as HandlerTarget
  vm.setWorld(target.parentWorldId)
  vm.release(frame)

  if (interrupted) {
    if (target.asyncSettling !== undefined) target.asyncSettling.reject(error)
    return false
  }

  if (target.spec.throwClause !== undefined) {
    const errVal = error instanceof Throw ? error.value : error instanceof PendingThrow ? error.value : error
    if (target.fromAsyncWake && target.asyncSettling !== undefined) {
      vm.scheduler.enterSettlingCall(
        undefined,
        target.spec.throwClause,
        undefined,
        [errVal as Value],
        Mode.SETTLE,
        target.asyncSettling,
        undefined,
        frame.origin,
      )
      return true
    }
    vm.pushInternal(
      internalCode("$vmHandleCall1"),
      [target.spec.throwClause, errVal as Value],
      frame.origin,
      Mode.CALLER,
    )
    return true
  }

  if (target.fromAsyncWake && target.asyncSettling !== undefined) {
    target.asyncSettling.reject(error)
    return vm.frames.length > 0
  }

  return false
}

// --- Standalone Portable Delimited Continuation Serialization (Content-Addressed Code!) ---

const CONTINUATION_FORMAT = "effscript-continuation-v1"

type SerializedContinuation = {
  readonly format: typeof CONTINUATION_FORMAT
  readonly codes: Readonly<Record<string, CodeJson>>
  readonly roots: ReadonlyArray<Encoded>
  readonly records: ReadonlyArray<CodecRecord>
}

export const serializeContinuation = (vm: Vm, k: ContinuationObj): Uint8Array => {
  const ctx = vm.ctx
  const names = ctx.intrinsics
  const bundledCodes: Record<string, CodeJson> = {}
  const internals = new Map<unknown, string>()
  for (const [name, value] of vm.intrinsics) if (!(value instanceof Obj)) internals.set(value, name)
  const sources = new Map(ctx.sources)
  for (const codes of vm.sourceCodes.values()) {
    const src = codes[0]?.sourceObj
    if (src !== undefined) sources.set(src.id, src)
  }

  const encoded = encode([k], {
    nameOf: (value) => names.nameOf(value),
    unchanged,
    anchorOf: (value) => (value === vm ? "vm" : value === vm.scheduler ? "scheduler" : undefined),
    nodeId: () => undefined,
    lost: [],
    strict: false,
    hosts: ctx.hosts,
    specs: effectVmSpecs(vm),
    external: (value): Json | undefined => {
      if (value === HOLE) return "hole"
      if (typeof value === "symbol" || value instanceof Obj) return undefined
      if (value instanceof Code) {
        if (value.source.id === "@prelude" || value.source.id === "@vm-internal") {
          return ["builtin-code", value.source.id, value.index]
        }
        const h = value.contentHash
        if (!(h in bundledCodes)) {
          const json = codeToJson(value)
          // Strip source-specific AST sites for portable cross-program execution.
          bundledCodes[h] = { ...json, sites: [] }
        }
        return ["code-hash", h]
      }
      const internal = internals.get(value)
      if (internal !== undefined) return ["intrinsic", internal]
      // Strip AstNodes so serialized continuations don't carry original AST objects.
      if (typeof value === "object" && value !== null && "type" in value && "start" in value && "end" in value) {
        return "no-site"
      }
      return undefined
    },
  })

  const payload: SerializedContinuation = {
    format: CONTINUATION_FORMAT,
    codes: bundledCodes,
    roots: encoded.roots,
    records: encoded.records,
  }
  return new TextEncoder().encode(JSON.stringify(payload))
}

export const deserializeContinuation = (vm: Vm, bytes: Uint8Array): ContinuationObj => {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch (err) {
    throw new SnapshotError(`Invalid continuation bytes: ${String(err)}`)
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as SerializedContinuation).format !== CONTINUATION_FORMAT
  ) {
    throw new SnapshotError("Invalid continuation payload format.")
  }
  const payload = parsed as SerializedContinuation

  // Register any content-addressed functions bundled with this continuation into `vm.codeByHash`.
  const restoredCodes = new Map<string, Code>()
  for (const [hash, json] of Object.entries(payload.codes)) {
    const existing = vm.codeByHash.get(hash)
    if (existing !== undefined) {
      restoredCodes.set(hash, existing)
    } else {
      const code = codeFromJson(json, undefined as never)
      if (code.contentHash !== hash) {
        throw new SnapshotError(`Content hash mismatch for serialized function '${code.name}'.`)
      }
      vm.codeByHash.set(hash, code)
      restoredCodes.set(hash, code)
    }
  }

  const ctx = vm.ctx
  const preludeCodes = compiledPrelude().codes
  const internalCodes = getInternalPrelude().codes

  const decoded = decode(
    { roots: payload.roots, records: payload.records },
    {
      named: (name) => ctx.intrinsics.valueOf(name),
      anchor: (name) => (name === "vm" ? vm : name === "scheduler" ? vm.scheduler : undefined),
      node: () => undefined,
      interruption: () => new Interruption(),
      hosts: ctx.hosts,
      specs: effectVmSpecs(vm),
      external: (data) => {
        if (data === "hole") return HOLE
        if (data === "no-site") return undefined
        if (!Array.isArray(data)) return undefined
        if (data[0] === "intrinsic" && typeof data[1] === "string") {
          const v = vm.intrinsics.get(data[1])
          return v instanceof Obj ? undefined : v
        }
        if (data[0] === "builtin-code" && typeof data[1] === "string" && typeof data[2] === "number") {
          return data[1] === "@vm-internal" ? internalCodes[data[2]] : preludeCodes[data[2]]
        }
        if (data[0] === "code-hash" && typeof data[1] === "string") {
          return restoredCodes.get(data[1]) ?? vm.codeByHash.get(data[1])
        }
        return undefined
      },
    },
  )

  const k = decoded[0]
  if (!(k instanceof ContinuationObj)) {
    throw new SnapshotError("Deserialized payload is not a Continuation.")
  }
  // Ensure any world parent ids from the serialized continuation don't collide with `vm.worldCounter`.
  let maxWorld = vm.worldCounter
  if (k.worldId > maxWorld) maxWorld = k.worldId
  for (const [c, p] of k.worldParents) {
    if (c > maxWorld) maxWorld = c
    if (p > maxWorld) maxWorld = p
    if (!vm.worldParents.has(c)) vm.worldParents.set(c, p)
  }
  vm.worldCounter = maxWorld
  return k
}

// Late-bound codec spec accessor (injected from snapshot.ts to avoid circular dependency).
let allVmSpecs: (() => ReadonlyArray<ClassSpec>) | undefined
export const registerEffectVmSpecsProvider = (provider: () => ReadonlyArray<ClassSpec>): void => {
  allVmSpecs = provider
}
const effectVmSpecs = (_vm: Vm): ReadonlyArray<ClassSpec> => allVmSpecs?.() ?? []

/** Codec specs for all algebraic-effect VM classes (used by both full snapshots and delimited continuations). */
export const effectClassSpecs = (): ReadonlyArray<ClassSpec> => [
  {
    name: "EffectOpObj",
    ctor: EffectOpObj,
    fields: ["name", "key", "named"],
    obj: true,
    constants: { tag: "EffectOp" },
  },
  {
    name: "SharedCellObj",
    ctor: SharedCellObj,
    fields: ["value"],
    obj: true,
    constants: { tag: "SharedCell" },
  },
  {
    name: "HandlerSpec",
    ctor: HandlerSpec,
    fields: ["clauses", "wildcardClause", "returnClause", "throwClause", "shallow", "isolate", "oneShot"],
  },
  {
    name: "HandlerTarget",
    ctor: HandlerTarget,
    fields: ["spec", "worldId", "parentWorldId", "asyncSettling", "asyncInner", "fromAsyncWake"],
  },
  {
    name: "HandlerEnv",
    ctor: HandlerEnv,
    fields: ["spec", "worldId", "parent", "asyncSettling", "asyncInner"],
  },
  {
    name: "AsyncOpClauseTarget",
    ctor: AsyncOpClauseTarget,
    fields: ["settling", "innerPromise", "continuation"],
  },
  {
    name: "ContinuationAbort",
    ctor: ContinuationAbort,
    fields: ["reason"],
  },
  {
    name: "AbortBarrierTarget",
    ctor: AbortBarrierTarget,
    fields: ["parentWorldId", "onAbortHooks", "reason"],
  },
  {
    name: "ResourceGuardObj",
    ctor: ResourceGuardObj,
    fields: ["released", "name", "oneShotOnly", "allowSerialize", "onFork", "onSuspend", "onAbort"],
    obj: true,
    constants: { tag: "ResourceGuard" },
  },
  {
    name: "DelimitedSchedulerObj",
    ctor: DelimitedSchedulerObj,
    fields: ["queue", "active", "prevDelimited"],
    obj: true,
    constants: { tag: "DelimitedScheduler" },
  },
  {
    name: "ContinuationObj",
    ctor: ContinuationObj,
    fields: [
      "used",
      "aborted",
      "frames",
      "markerCode",
      "markerPc",
      "markerSp",
      "spec",
      "worldId",
      "worldParents",
      "opName",
      "asyncSettling",
      "asyncInner",
      "guards",
    ],
    obj: true,
    constants: { tag: "Continuation" },
  },
]

/** Registers VM-internal `$` intrinsics used by `$vmRunDelimited`, `$vmForkResume`, and `$vmSuspendSerialize`. */
export const registerEffectIntrinsics = (map: Map<string, unknown>, vm: Vm): void => {
  const add = (name: string, fn: (args: Array<Value>) => Value | Push) => {
    map.set(name, new VmIntrinsic(name, fn))
  }
  add("$ResumeDirect", ([k, val, shallow]) => new Push("Effect.resume", [k, val, Boolean(shallow), true]))
  add("$SerializeDirect", ([k]) => new Push("Effect.serialize", [k, true]))
  add("$DelimitedStart", () => new Push("Effect.delimitedStart", []))
  add("$DelimitedCount", ([sched]) => {
    const s = sched as DelimitedSchedulerObj
    // Re-activate this branch's delimited scheduler after a multi-shot `Effect.Schedule` resume!
    if (s.active) vm.scheduler.activeDelimited = s
    return s.queue.length
  })
  add("$DelimitedStep", ([sched, pick]) => new Push("Effect.delimitedStep", [sched, pick]))
  add("$DelimitedFinish", ([sched, promise]) => new Push("Effect.delimitedFinish", [sched, promise]))
  add("$DelimitedClose", ([sched]) => new Push("Effect.delimitedClose", [sched]))
}

// --- Guest Globals: `Effect` & `Continuation` ---

export const continuationGlobal = <R>(ctx: Interpreter<R>): Obj => {
  const builtins = ctx.builtins
  const contObj = new Obj(builtins.Object)
  define(
    contObj,
    "fromBytes",
    native(builtins, {
      name: "fromBytes",
      length: 1,
      call: (_, args) => new Push("Effect.deserialize", [args[0]]),
    }),
    hidden,
  )
  return contObj
}

export const effectGlobal = <R>(ctx: Interpreter<R>): Obj => {
  const builtins = ctx.builtins

  // EffectOp.prototype
  const opSelf = (thisValue: Value, method: string): EffectOpObj =>
    receiver(EffectOpObj, thisValue, `EffectOp.prototype.${method}`)
  methods(builtins, builtins.EffectOp, [
    ["toString", 0, (thisValue) => opSelf(thisValue, "toString").key],
    ["valueOf", 0, (thisValue) => opSelf(thisValue, "valueOf").key],
  ])
  defineAccessor(builtins.EffectOp, "name", (thisValue) => opSelf(thisValue, "name").name)
  defineAccessor(builtins.EffectOp, "key", (thisValue) => opSelf(thisValue, "key").key)
  defineAccessor(builtins.EffectOp, "named", (thisValue) => opSelf(thisValue, "named").named)

  // SharedCell.prototype
  const cellSelf = (thisValue: Value, method: string): SharedCellObj =>
    receiver(SharedCellObj, thisValue, `SharedCell.prototype.${method}`)
  defineAccessor(
    builtins.SharedCell,
    "value",
    (thisValue) => cellSelf(thisValue, "value").value,
    (thisValue, v) => {
      cellSelf(thisValue, "value").value = v
    },
  )

  // ResourceGuard.prototype
  const guardSelf = (thisValue: Value, method: string): ResourceGuardObj =>
    receiver(ResourceGuardObj, thisValue, `ResourceGuard.prototype.${method}`)
  methods(builtins, builtins.ResourceGuard, [
    [
      "release",
      0,
      (thisValue) => {
        guardSelf(thisValue, "release").released = true
        return undefined
      },
    ],
  ])
  defineAccessor(builtins.ResourceGuard, "released", (thisValue) => guardSelf(thisValue, "released").released)
  defineAccessor(builtins.ResourceGuard, "name", (thisValue) => guardSelf(thisValue, "name").name)

  // Continuation.prototype
  const contSelf = (thisValue: Value, method: string): ContinuationObj =>
    receiver(ContinuationObj, thisValue, `Continuation.prototype.${method}`)
  methods(builtins, builtins.Continuation, [
    ["resume", 1, (thisValue, args) => new Push("Effect.resume", [contSelf(thisValue, "resume"), args[0], false])],
    [
      "resumeShallow",
      1,
      (thisValue, args) => new Push("Effect.resume", [contSelf(thisValue, "resumeShallow"), args[0], true]),
    ],
    ["throw", 1, (thisValue, args) => new Push("Effect.throw", [contSelf(thisValue, "throw"), args[0]])],
    ["abort", 1, (thisValue, args) => new Push("Effect.abort", [contSelf(thisValue, "abort"), args[0]])],
    ["clone", 0, (thisValue) => new Push("Effect.clone", [contSelf(thisValue, "clone")])],
    ["toBytes", 0, (thisValue) => new Push("Effect.serialize", [contSelf(thisValue, "toBytes")])],
  ])
  defineAccessor(builtins.Continuation, "used", (thisValue) => contSelf(thisValue, "used").used)
  defineAccessor(builtins.Continuation, "aborted", (thisValue) => contSelf(thisValue, "aborted").aborted)
  defineAccessor(builtins.Continuation, "op", (thisValue) => contSelf(thisValue, "op").opName)
  defineAccessor(builtins.Continuation, "oneShot", (thisValue) => contSelf(thisValue, "oneShot").spec.oneShot)

  // Effect namespace object
  const effectObj = new Obj(builtins.Object)
  define(effectObj, "wildcard", WILDCARD_KEY, readonly)
  define(effectObj, "Schedule", new EffectOpObj(builtins.EffectOp, SCHEDULE_OP_NAME, SCHEDULE_OP_NAME, true), readonly)
  define(
    effectObj,
    "op",
    native(builtins, {
      name: "op",
      length: 1,
      call: (_, args) => {
        const name = args[0]
        if (typeof name !== "string" || name.length === 0) {
          throw typeError("Effect.op expects a non-empty string name.")
        }
        const opts = args[1]
        const named = opts instanceof Obj ? Boolean(get(opts, "named")) : false
        return new Push("Effect.op", [name, named])
      },
    }),
    hidden,
  )
  define(
    effectObj,
    "named",
    native(builtins, {
      name: "named",
      length: 1,
      call: (_, args) => {
        const name = args[0]
        if (typeof name !== "string" || name.length === 0) {
          throw typeError("Effect.named expects a non-empty string name.")
        }
        return new Push("Effect.op", [name, true])
      },
    }),
    hidden,
  )
  define(
    effectObj,
    "perform",
    native(builtins, {
      name: "perform",
      length: 2,
      call: (_, args) => new Push("Effect.perform", [args[0], args[1]]),
    }),
    hidden,
  )
  define(
    effectObj,
    "handle",
    native(builtins, {
      name: "handle",
      length: 3,
      call: (_, args) => new Push("Effect.handle", [args[0], args[1], args[2]]),
    }),
    hidden,
  )
  define(
    effectObj,
    "shallow",
    native(builtins, {
      name: "shallow",
      length: 2,
      call: (_, args) => {
        const opts = new Obj(builtins.Object)
        if (args[2] instanceof Obj) {
          for (const k of keys(args[2])) define(opts, k, get(args[2], k))
        }
        define(opts, "shallow", true)
        return new Push("Effect.handle", [args[0], args[1], opts])
      },
    }),
    hidden,
  )
  define(
    effectObj,
    "shared",
    fn(builtins, "shared", 1, (_, args) => new SharedCellObj(builtins.SharedCell, args[0])),
    hidden,
  )
  define(
    effectObj,
    "guard",
    native(builtins, {
      name: "guard",
      length: 1,
      call: (_, args) => new Push("Effect.guard", [args[0]]),
    }),
    hidden,
  )
  define(
    effectObj,
    "runDelimited",
    native(builtins, {
      name: "runDelimited",
      length: 1,
      call: (_, args) => new Push("Effect.delimitedRun", [args[0]]),
    }),
    hidden,
  )
  define(
    effectObj,
    "serialize",
    native(builtins, {
      name: "serialize",
      length: 1,
      call: (_, args) => new Push("Effect.serialize", [args[0]]),
    }),
    hidden,
  )
  define(
    effectObj,
    "deserialize",
    native(builtins, {
      name: "deserialize",
      length: 1,
      call: (_, args) => new Push("Effect.deserialize", [args[0]]),
    }),
    hidden,
  )
  return effectObj
}
