import { Code, codeFromJson, codeToJson, hashCodeUnit, validateCodeUnit, type CodeJson } from "./code.js"
import { openSealed, seal, SEAL_OVERHEAD } from "./runtime/seal.js"
import { setActiveWorld } from "./world.js"
import { Cell, CodeFlags, EMPTY_CELLS, HOLE, Op, PutKind } from "./opcodes.js"
import { getInternalPrelude, internalCode, VmIntrinsic } from "./prelude/internal.js"
import { compiledPrelude } from "./prelude/prelude.js"
import { type AstNode, PendingThrow, rangeError, Throw, typeError } from "./runtime/model.js"
import type { Interpreter } from "./runtime/interpreter.js"
import { createErrorValue } from "./runtime/intrinsics.js"
import { fn, methods, native, receiver } from "./runtime/native.js"
import {
  Arguments,
  Arr,
  ArrayBufferObj,
  BoundFn,
  Bytes,
  Callable,
  ClassInfo,
  type Cursor,
  type CustomIterator,
  DateObj,
  define,
  defineAccessor,
  ErrorObj,
  Fn,
  type GeneratorEntry,
  GeneratorObj,
  get,
  HeadersObj,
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
  URLObj,
  URLSearchParamsObj,
  type Value,
  WeakMapObj,
  WeakSetObj,
} from "./runtime/objects.js"
import { capability } from "./runtime/promises.js"
import { type GeneratorRequest, Interruption, MAX_CALL_DEPTH, Push } from "./runtime/signals.js"
import { deleted, OrderedTable } from "./runtime/table.js"
import { type Combination, type Job, Resolving, type Reaction } from "./scheduler.js"
import {
  type ClassSpec,
  decode,
  encode,
  type Encoded,
  EXTERNAL_UNDEFINED,
  type Json,
  type Record as CodecRecord,
  SnapshotError,
} from "./snapshot/codec.js"
import { CustomIter, Frame, Mode, VmInternalFn, type Vm } from "./vm.js"
import { AsyncFromSyncIterator } from "./generators.js"
import { BufferObj } from "./stdlib/buffer.js"
import { TextDecoderObj } from "./stdlib/bytes.js"
import type { Parked, SettlingTarget } from "./async.js"

/** Wildcard key in a handler object: catches any named effect not matched by a specific clause. */
export const WILDCARD_KEY = "*"

/** Built-in named operation emitted by delimited sub-schedulers whenever > 1 microtask is ready. */
export const SCHEDULE_OP_NAME = "Effect.Schedule"

/** Prefix for unforgeable lexical capability keys (paired with a 128-bit random UUID; plain strings can NEVER match it). */
const LEXICAL_KEY_PREFIX = "\0eff-cap:"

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
    readonly savedDelimited: DelimitedSchedulerObj | undefined,
    readonly guards: Array<ResourceGuardObj>,
    readonly reason: Value,
  ) {}
}

/**
 * First-class algebraic effect operation descriptor.
 *
 * - Lexical ops (`Effect.op("Choose")`) carry a 128-bit random unforgeable key (`\0eff-cap:<uuid>`), and plain
 *   string operands to `Effect.perform(...)` are NEVER allowed to match lexical clauses.
 * - Named ops (`Effect.named("AskLLM")`) carry `key === name` so they match host comodels and cross-program
 *   serialized continuations by name.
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

  /** What the op prints as: its name, or `<lexical:name>`. Never a lexical op's key, which is its capability. */
  override toString(): string {
    return this.named ? this.name : `<lexical:${this.name}>`
  }

  /** A property key names the op's clause in a handler object (`{ [op](arg, k) {} }`), so it is the key itself. */
  override toPropertyKey(): string {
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
 * while all other local mutations isolate per branch.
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

/**
 * Linear / affine resource lifecycle guard (`Effect.guard`).
 * Cloned per transactional branch so releasing a guard in branch 1 never clears it in branch 2;
 * fork/shot enforcement uses `ContinuationObj.shotState` (shared across `k.clone()`).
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

  /** Matches an operation; plain string performs (`isLexical === false`) can NEVER match a lexical capability key. */
  match(opKey: string, isLexical: boolean): { readonly clause: Callable; readonly wildcard: boolean } | undefined {
    const keyIsLexical = opKey.startsWith(LEXICAL_KEY_PREFIX)
    if (keyIsLexical && !isLexical) return undefined
    const direct = this.clauses.get(opKey)
    if (direct !== undefined) return { clause: direct, wildcard: false }
    if (!isLexical && this.wildcardClause !== undefined) return { clause: this.wildcardClause, wildcard: true }
    return undefined
  }
}

/** Target stored on a `Mode.HANDLE` marker frame. */
export class HandlerTarget {
  constructor(
    readonly spec: HandlerSpec,
    readonly worldId: number,
    readonly parentWorldId: number,
    readonly savedDelimited: DelimitedSchedulerObj | undefined = undefined,
    readonly asyncSettling: SettlingTarget | undefined = undefined,
    readonly asyncInner: PromiseObj | undefined = undefined,
    readonly fromAsyncWake: boolean = false,
    /**
     * A resumed shot of a continuation captured after an `await` woke: the shot's cloned promise chain (the awaiting
     * callers' frames, up to the handled body) already settles `asyncSettling`, so the marker only hands the caller of
     * `k.resume` the shot's answer promise.
     */
    readonly chained: boolean = false,
  ) {}
}

/** Immutable dynamic handler environment attached to parked `await` and `.then`/`.finally` reactions. */
export class HandlerEnv {
  constructor(
    readonly spec: HandlerSpec,
    readonly worldId: number,
    readonly parent: HandlerEnv | undefined,
    readonly asyncSettling: SettlingTarget | undefined,
    readonly asyncInner: PromiseObj | undefined,
  ) {}
}

/** Settling target for an op handler clause invoked from a woken async job. */
export class AsyncOpClauseTarget implements SettlingTarget {
  constructor(readonly settling: SettlingTarget) {}

  resolve(value: Value): void {
    this.settling.resolve(value)
  }

  reject(reason: unknown): void {
    this.settling.reject(reason)
  }
}

/**
 * First-class, multi-shot, serializable delimited continuation.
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
    readonly savedDelimited: DelimitedSchedulerObj | undefined = undefined,
    readonly asyncSettling: SettlingTarget | undefined = undefined,
    readonly asyncInner: PromiseObj | undefined = undefined,
    readonly guards: Array<ResourceGuardObj> = [],
    readonly shotState: { count: number } = { count: 0 },
    /**
     * Captured inside an async job (after an `await` woke, or in a `.then` callback): its frames' promise chain runs on
     * to the handled body's answer, so every resume clones that chain and settles its own answer from it.
     */
    readonly asyncChained: boolean = false,
    /**
     * The world each of `guards` belongs to, in this continuation's own worlds: the handler world it was made in. A
     * resumed shot registers each guard under that world's copy, so a handler inside the shot that captures again finds
     * it, whether the guard itself was copied (isolating handlers) or is shared (`isolate: false`).
     */
    readonly guardOwners: Array<number> = guards.map((g) => g.world),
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

// --- World Ancestry Helpers ---

export const isWorldInSubtree = (
  world: number,
  rootWorld: number,
  parents: ReadonlyMap<number, number>,
): boolean => {
  if (world === 0 || rootWorld === 0) return false
  let cur: number | undefined = world
  let steps = 0
  while (cur !== undefined && cur !== 0 && steps++ < 4096) {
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

// --- Transactional World Graph Cloner (Bijective Subtree Remapping + Exhaustive Subclass Support) ---

/**
 * Where a graph clone takes fresh worlds, promise ids and pending-promise counts from, and where it parks the cloned
 * awaits. The live sink allocates straight from the VM; an import stages everything (`StagedCloneSink`) and commits only
 * once the whole continuation is known good.
 */
export type CloneSink = {
  allocateWorld(parent: number): number
  nextPromiseId(): number
  pendingPromise(): void
  park(frame: Frame, parked: Parked, template: boolean): void
  /** Registers a cloned Map/Set iterator position with its table, so the table moves it when it compacts. */
  track(table: OrderedTable, cursor: Position): void
}

const liveSink = (vm: Vm): CloneSink => ({
  allocateWorld: (parent) => vm.allocateWorld(parent),
  nextPromiseId: () => vm.scheduler.nextID++,
  pendingPromise: () => {
    vm.scheduler.pending++
  },
  park: (frame, parked, template) => {
    if (template) vm.scheduler.parkedTemplates.set(frame, parked)
    else vm.scheduler.parked.set(frame, parked)
  },
  track: (table, cursor) => {
    table.track(cursor)
  },
})

/**
 * A clone sink that changes nothing in the VM until `commit`: world ids, promise ids and pending counts are handed out
 * as the VM would hand them out next, and recorded. Nothing runs between staging and commit, so they are the same.
 */
class StagedCloneSink implements CloneSink {
  readonly worlds: Array<readonly [number, number]> = []
  private promises = 0
  private pending = 0
  private readonly parks: Array<readonly [Frame, Parked, boolean]> = []
  private readonly cursors: Array<readonly [OrderedTable, Position]> = []
  constructor(private readonly vm: Vm) {}
  allocateWorld(parent: number): number {
    const id = this.vm.worldCounter + this.worlds.length + 1
    this.worlds.push([id, parent])
    return id
  }
  nextPromiseId(): number {
    return this.vm.scheduler.nextID + this.promises++
  }
  pendingPromise(): void {
    this.pending++
  }
  park(frame: Frame, parked: Parked, template: boolean): void {
    this.parks.push([frame, parked, template])
  }
  /** A cursor on a live table (a host global's Map) is registered only on commit, so a failed import leaves none. */
  track(table: OrderedTable, cursor: Position): void {
    this.cursors.push([table, cursor])
  }
  commit(): void {
    const vm = this.vm
    for (const [id, parent] of this.worlds) vm.worldParents.set(id, parent)
    vm.worldCounter += this.worlds.length
    vm.scheduler.nextID += this.promises
    vm.scheduler.pending += this.pending
    for (const [frame, parked, template] of this.parks) {
      if (template) vm.scheduler.parkedTemplates.set(frame, parked)
      else vm.scheduler.parked.set(frame, parked)
    }
    for (const [table, cursor] of this.cursors) table.track(cursor)
  }
}

export type CloneOptions = {
  /** Extra child -> parent world entries for the source subtree (a continuation's own record of its worlds). */
  readonly extraParents?: ReadonlyArray<readonly [number, number]> | undefined
  /**
   * False for `isolate: false` handlers: the program's own objects (arrays, maps, closures' cells, user objects) stay
   * shared between shots. The async control flow is still the shot's own: frames, promises with their reactions and
   * resolving functions, handler targets and environments, and delimited schedulers are copied, and the subtree's
   * worlds are still remapped, so each shot settles its own answer and keeps its own handler (and guard) worlds.
   */
  readonly isolate?: boolean | undefined
  /** More roots to clone along with the frames, through the same memo (a continuation's scheduler and guards). */
  readonly extraRoots?: ReadonlyArray<unknown> | undefined
  /**
   * Replacements seeded into the memo: every reference to a key in the cloned graph becomes its value. A resumed async
   * shot replaces the handler's answer target with the shot's own, so the cloned promise chain settles that one.
   */
  readonly substitutions?: ReadonlyArray<readonly [unknown, unknown]> | undefined
  /** Where fresh ids come from; the live VM by default. */
  readonly sink?: CloneSink | undefined
  /**
   * The clone is a continuation template (its frames never run, only clones of them): its parked awaits are recorded
   * as templates, and parked awaits it takes over from the live stack stop being live.
   */
  readonly template?: boolean | undefined
  /**
   * Import mode: the frames were just decoded from another VM's bytes, and `donorParents` is that VM's record of the
   * continuation's worlds. Donor world ids live in their own namespace (a receiver's world with the same number is
   * unrelated), so ancestry is read from `donorParents` only, every decoded object is copied, worlds inside the donor
   * subtree get fresh receiver worlds, and worlds outside it become the root world.
   */
  readonly donorParents?: ReadonlyMap<number, number> | undefined
  /**
   * A promise the live program still settles (a captured `.then` callback's derived promise, which the op clause
   * settles): the frames awaiting it stay live, so a template does not take over their parked entries.
   */
  readonly liveAnswer?: PromiseObj | undefined
}

/** How many fills `cloneWorldGraph` nests before it queues the next (see `fill` there). */
const CLONE_NESTING = 256

/**
 * Clones `frames` and every mutable VM object reachable from `frames` whose allocation `world` is
 * inside `rootWorld`'s subtree. Preserves the exact nested world hierarchy via a bijective `worldMap`
 * (`oldWorld -> freshWorld`) so nested handlers retain full transactional isolation across outer resumes.
 */
export const cloneWorldGraph = (
  vm: Vm,
  frames: ReadonlyArray<Frame>,
  rootWorld: number,
  newRootWorld: number,
  options: CloneOptions = {},
): {
  readonly frames: Array<Frame>
  readonly extra: Array<unknown>
  readonly worldMap: Map<number, number>
  /** The world `oldWorld` became in the clone (allocating it if nothing reached it yet); others are unchanged. */
  readonly remap: (oldWorld: number) => number
  /**
   * Generators the clone shares with its source (`isolate: false`) whose body it holds mid-run, on its stack or
   * parked at an `await`. A shot that runs the clone takes them over: whatever an earlier shot left them as, they are
   * running that body again.
   */
  readonly running: ReadonlyArray<GeneratorObj>
} => {
  const isolate = options.isolate ?? true
  const extraRoots = options.extraRoots
  const sink = options.sink ?? liveSink(vm)
  const template = options.template === true
  const donorParents = options.donorParents
  const importing = donorParents !== undefined
  const liveAnswer = options.liveAnswer
  // Inside the reactions of `liveAnswer` (at any depth), parked entries stay live.
  let insideLiveAnswer = 0
  let parents: ReadonlyMap<number, number>
  if (importing) {
    parents = donorParents
  } else {
    const merged = new Map<number, number>(vm.worldParents)
    if (options.extraParents !== undefined) {
      for (const [c, p] of options.extraParents) {
        if (!merged.has(c)) merged.set(c, p)
      }
    }
    parents = merged
  }
  const inSubtree = (w: number): boolean => w === rootWorld || isWorldInSubtree(w, rootWorld, parents)
  // `inControl`: async control flow (promises, resolving functions, delimited schedulers) made in the subtree, copied
  // per shot even under `isolate: false`. `inWorld`: the program's own objects, copied only when isolating.
  const inControl = (w: number): boolean => (importing ? true : isWorldInSubtree(w, rootWorld, parents))
  const inWorld = (w: number): boolean => (importing ? true : isolate && isWorldInSubtree(w, rootWorld, parents))
  const worldMap = new Map<number, number>([[rootWorld, newRootWorld]])
  // Map/Set positions to register once the whole graph is cloned (their tables may still be filling in).
  const cursors: Array<readonly [MapObj | SetObj, Position]> = []
  // Generators the shots share whose body the clone holds running (see `running` in the result).
  const runningShared = new Set<GeneratorObj>()

  // Lazily allocates a fresh mirrored world preserving parent-child ancestry inside `rootWorld`'s subtree. Worlds are
  // remapped whether or not objects are isolated: handler targets, guards and a shot's new objects live in its worlds.
  const remapWorld = (oldWorld: number): number => {
    if (importing ? !inSubtree(oldWorld) : !inControl(oldWorld)) return importing ? 0 : oldWorld
    const mapped = worldMap.get(oldWorld)
    if (mapped !== undefined) return mapped
    const oldParent = parents.get(oldWorld) ?? 0
    const newParent = oldParent !== 0 && inSubtree(oldParent) ? remapWorld(oldParent) : newRootWorld
    const fresh = sink.allocateWorld(newParent)
    worldMap.set(oldWorld, fresh)
    return fresh
  }

  const memo = new Map<unknown, unknown>(options.substitutions ?? [])
  // Filling in a copy (an object's properties, an array's items, a cell's value, a collection's entries) recurses into
  // what it holds. Past `CLONE_NESTING` nested fills the fill is queued instead, to run once the current one unwinds:
  // a long chain (a linked list thousands deep) clones in bounded stack, as the serializer walks it. Each copy is in the
  // memo before it is filled, so every reference still reaches the one copy, and the queue is drained before anything
  // reads the clone. A queued fill keeps the live-answer depth it was queued under.
  let nesting = 0
  const queued: Array<readonly [() => void, number]> = []
  const fill = (task: () => void): void => {
    if (nesting >= CLONE_NESTING) {
      queued.push([task, insideLiveAnswer])
      return
    }
    nesting++
    try {
      task()
    } finally {
      nesting--
    }
  }
  const drainQueued = (): void => {
    for (let next = queued.pop(); next !== undefined; next = queued.pop()) {
      const outer = insideLiveAnswer
      insideLiveAnswer = next[1]
      try {
        fill(next[0])
      } finally {
        insideLiveAnswer = outer
      }
    }
  }
  const prevWorld = setActiveWorld(newRootWorld)
  try {
    const cloneValue = <T>(val: T): T => {
      if (val === null || val === undefined || typeof val !== "object") return val
      const existing = memo.get(val)
      if (existing !== undefined) return existing as T

      if (val instanceof Frame) return cloneFrame(val) as unknown as T
      if (val instanceof Cell) {
        if (!inWorld(val.world)) return val
        const copy = new Cell(HOLE)
        copy.world = remapWorld(val.world)
        memo.set(val, copy)
        fill(() => {
          copy.v = cloneValue(val.v)
        })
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
        if (!inControl(val.worldId)) return val
        const mappedWorld = remapWorld(val.worldId)
        const mappedParent = remapWorld(val.parentWorldId)
        const copy = new HandlerTarget(
          cloneValue(val.spec),
          mappedWorld,
          mappedParent,
          cloneValue(val.savedDelimited),
          cloneValue(val.asyncSettling),
          cloneValue(val.asyncInner),
          val.fromAsyncWake,
          val.chained,
        )
        memo.set(val, copy)
        return copy as unknown as T
      }
      if (val instanceof HandlerEnv) {
        const copy = new HandlerEnv(
          cloneValue(val.spec),
          remapWorld(val.worldId),
          cloneValue(val.parent),
          cloneValue(val.asyncSettling),
          cloneValue(val.asyncInner),
        )
        memo.set(val, copy)
        return copy as unknown as T
      }
      if (val instanceof HandlerSpec) {
        const clauses = new Map<string, Callable>()
        const copy = new HandlerSpec(clauses, undefined, undefined, undefined, val.shallow, val.isolate, val.oneShot)
        memo.set(val, copy)
        fill(() => {
          for (const [k, c] of val.clauses) clauses.set(k, cloneValue(c))
          ;(copy as { wildcardClause: Callable | undefined }).wildcardClause = cloneValue(val.wildcardClause)
          ;(copy as { returnClause: Callable | undefined }).returnClause = cloneValue(val.returnClause)
          ;(copy as { throwClause: Callable | undefined }).throwClause = cloneValue(val.throwClause)
        })
        return copy as unknown as T
      }
      if (val instanceof Resolving) {
        if (!inControl(val.promise.world)) return val
        const clonedPromise = cloneValue(val.promise)
        // Cloning the promise may have reached these resolving functions again (through one of its reactions).
        const again = memo.get(val)
        if (again !== undefined) return again as T
        const copy = new Resolving(vm.scheduler, clonedPromise, val.site)
        copy.done = val.done
        memo.set(val, copy)
        return copy as unknown as T
      }
      if (val instanceof OrderedTable) {
        const copy = new OrderedTable()
        memo.set(val, copy)
        fill(() =>
          copy.copyFrom(
            val,
            (k) => cloneValue(k),
            (v) => cloneValue(v),
          ),
        )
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
        if (clonedSource instanceof MapObj || clonedSource instanceof SetObj) cursors.push([clonedSource, copy])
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
        // A generator is the program's object, shared like any other, so every reference to it (a local, a property)
        // is still the one generator in each shot. What is a shot's own about it are the requests pending when it was
        // captured: a running body's frame and a pending `return`'s reaction carry copies of them (`clonePending`).
        const control = val instanceof PromiseObj || val instanceof Resolver || val instanceof DelimitedSchedulerObj
        if (!(control ? inControl(val.world) : inWorld(val.world))) return val
        return cloneObj(val) as unknown as T
      }
      if (Array.isArray(val)) {
        const copy: Array<unknown> = new Array(val.length)
        memo.set(val, copy)
        fill(() => {
          for (let i = 0; i < val.length; i++) {
            if (i in val) copy[i] = cloneValue(val[i])
          }
        })
        return copy as unknown as T
      }
      return val
    }

    const copyObjProps = (src: Obj, dst: Obj): void => fill(() => fillObjProps(src, dst))

    const fillObjProps = (src: Obj, dst: Obj): void => {
      dst.extensible = src.extensible
      dst.hasProgramAccessors = src.hasProgramAccessors
      dst.proto = src.proto === null ? null : cloneValue(src.proto)
      dst.world = remapWorld(src.world)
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
      if (obj.constructor === Obj) {
        const copy = new Obj(obj.proto)
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof Arr) {
        const items: Array<Value> = new Array(obj.items.length)
        const copy = new Arr(baseProto, items)
        memo.set(obj, copy)
        fill(() => {
          for (let i = 0; i < obj.items.length; i++) {
            if (i in obj.items) items[i] = cloneValue(obj.items[i])
          }
        })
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
        fill(() => {
          ;(copy as { target: Callable }).target = cloneValue(obj.target)
          ;(copy as { boundThis: Value }).boundThis = cloneValue(obj.boundThis)
          ;(copy as unknown as { boundArgs: ReadonlyArray<Value> }).boundArgs = obj.boundArgs.map((a) => cloneValue(a))
        })
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof MapObj) {
        const copy = new MapObj(baseProto)
        memo.set(obj, copy)
        fill(() => {
          ;(copy as { map: OrderedTable }).map = cloneValue(obj.map)
        })
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof SetObj) {
        const copy = new SetObj(baseProto)
        memo.set(obj, copy)
        fill(() => {
          ;(copy as { set: OrderedTable }).set = cloneValue(obj.set)
        })
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof WeakMapObj) {
        const copy = new WeakMapObj(baseProto)
        memo.set(obj, copy)
        fill(() => {
          for (const [k, v] of obj.map) copy.map.set(cloneValue(k), cloneValue(v))
        })
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof WeakSetObj) {
        const copy = new WeakSetObj(baseProto)
        memo.set(obj, copy)
        fill(() => {
          for (const k of obj.set) copy.set.add(cloneValue(k))
        })
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof PromiseObj) {
        const copy = new PromiseObj(baseProto, sink.nextPromiseId())
        memo.set(obj, copy)
        copy.state = obj.state
        copy.handled = obj.handled
        fill(() => {
          copy.result = cloneValue(obj.result)
        })
        // Queued, the reactions' fill keeps the live-answer depth it was queued under.
        const live = obj === liveAnswer
        if (live) insideLiveAnswer++
        try {
          fill(() => {
            copy.reactions = obj.reactions.map((r) => cloneReaction(r))
          })
        } finally {
          if (live) insideLiveAnswer--
        }
        if (copy.state === "pending") sink.pendingPromise()
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof GeneratorObj) {
        const copy = new GeneratorObj(baseProto, obj.asynchronous)
        memo.set(obj, copy)
        copy.state = obj.state
        fill(() => {
          copy.frame = obj.frame === undefined ? undefined : cloneValue(obj.frame)
          for (const item of obj.queue) copy.queue.push(cloneEntry(obj, item))
        })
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
      if (obj instanceof BufferObj) {
        let copy: BufferObj
        if (obj.buffer !== undefined) {
          const clonedBuf = cloneValue(obj.buffer)
          copy = new BufferObj(
            baseProto,
            new Uint8Array(clonedBuf.data, obj.bytes.byteOffset, obj.bytes.byteLength),
            clonedBuf,
          )
        } else {
          copy = new BufferObj(baseProto, obj.bytes.slice())
        }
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
        const copy = new IteratorObj(baseProto, cloneCursor(obj.cursor))
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof AsyncFromSyncIterator) {
        // A program iterator's record is a plain object, which `cloneValue` hands back as is: `cloneCursor` copies it
        // with its iterator (and so the iterator's own state), the same copy the adapter's close-on-rejection reaction
        // gets through the memo.
        const copy = new AsyncFromSyncIterator(baseProto, cloneCursor(obj.sync), obj.site)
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
      if (obj instanceof URLObj) {
        const urlCopy = new URL(obj.url.href)
        const copy = new URLObj(baseProto, obj.searchParams.proto ?? vm.ctx.builtins.URLSearchParams, urlCopy)
        memo.set(obj, copy)
        // Its `searchParams` may have been reached first (traversal order is the graph's): then that copy becomes this
        // URL's live search params, so every reference in the branch sees one pair, whichever was cloned first.
        const earlier = memo.get(obj.searchParams)
        if (earlier instanceof URLSearchParamsObj) {
          ;(earlier as { params: URLSearchParams }).params = urlCopy.searchParams
          ;(copy as { searchParams: URLSearchParamsObj }).searchParams = earlier
        } else {
          memo.set(obj.searchParams, copy.searchParams)
          copyObjProps(obj.searchParams, copy.searchParams)
        }
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof URLSearchParamsObj) {
        // Detached for now; if its owning URL is cloned later, that clone adopts this copy (see above).
        const copy = new URLSearchParamsObj(baseProto, new URLSearchParams(obj.params.toString()))
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof HeadersObj) {
        const copy = new HeadersObj(baseProto, new Headers(obj.headers))
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof TextDecoderObj) {
        const td = new TextDecoder("utf-8", { fatal: obj.decoder.fatal, ignoreBOM: obj.decoder.ignoreBOM })
        const copy = Object.create(TextDecoderObj.prototype) as TextDecoderObj
        memo.set(obj, copy)
        ;(copy as unknown as { props: Map<string | symbol, Slot> }).props = new Map()
        ;(copy as { intrinsic: number }).intrinsic = 0
        ;(copy as { decoder: TextDecoder }).decoder = td
        ;(copy as { ignoreBOM: boolean }).ignoreBOM = (obj as unknown as { ignoreBOM: boolean }).ignoreBOM
        ;(copy as { queued: Uint8Array }).queued = (obj as unknown as { queued: Uint8Array }).queued.slice()
        ;(copy as { seen: boolean }).seen = (obj as unknown as { seen: boolean }).seen
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof DelimitedSchedulerObj) {
        const copy = new DelimitedSchedulerObj(baseProto, cloneValue(obj.prevDelimited))
        copy.active = obj.active
        memo.set(obj, copy)
        fill(() => {
          for (const job of obj.queue) copy.queue.push(cloneJob(job))
        })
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
          remapWorld(obj.worldId),
          obj.worldParents.map(([c, p]) => [remapWorld(c), remapWorld(p)] as const),
          obj.opName,
          cloneValue(obj.savedDelimited),
          cloneValue(obj.asyncSettling),
          cloneValue(obj.asyncInner),
          obj.guards.map((g) => cloneValue(g)),
          obj.shotState,
          obj.asyncChained,
          obj.guards.map((_, i) => remapWorld(guardOwnerOf(obj, i))),
        )
        copy.used = obj.used
        copy.aborted = obj.aborted
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      // Exhaustive safety: refuse to silently drop internal state of an unsupported exotic Obj subclass!
      throw typeError(`Cannot clone unsupported host/builtin object of type '${obj.constructor.name}' across transactional branches.`)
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
        case "await": {
          copy = {
            kind: "await",
            frames: r.frames.map((f) => cloneValue(f)),
            ...(r.handlerEnv !== undefined ? { handlerEnv: cloneValue(r.handlerEnv) } : {}),
          }
          // The cloned frames are parked on the cloned promise: park them, so waking them clears their own entry. A
          // template takes over the live entry of frames that only it can wake now.
          const first = r.frames[0]
          if (first !== undefined && copy.frames[0] !== undefined) {
            const live = vm.scheduler.parked.get(first)
            const info = live ?? vm.scheduler.parkedTemplates.get(first)
            if (info !== undefined) {
              if (template && live !== undefined && !importing && insideLiveAnswer === 0) {
                vm.scheduler.parked.delete(first)
              }
              sink.park(
                copy.frames[0],
                { promise: cloneValue(info.promise), node: info.node, result: cloneValue(info.result) },
                template,
              )
            }
          }
          break
        }
        case "settle":
          copy = { kind: "settle", target: cloneValue(r.target) }
          break
        case "handler":
          copy = {
            kind: "handler",
            onFulfilled: cloneValue(r.onFulfilled),
            onRejected: cloneValue(r.onRejected),
            derived: cloneValue(r.derived),
            ...(r.handlerEnv !== undefined ? { handlerEnv: cloneValue(r.handlerEnv) } : {}),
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
            ...(r.handlerEnv !== undefined ? { handlerEnv: cloneValue(r.handlerEnv) } : {}),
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
        case "awaitReturn":
          copy = {
            kind: "awaitReturn",
            generator: cloneValue(r.generator),
            pending: clonePending(r.generator, r.pending, true) ?? [],
          }
          break
        case "asyncFromSync":
          copy = {
            kind: "asyncFromSync",
            made: cloneValue(r.made),
            done: r.done,
            close: r.close === undefined ? undefined : cloneCursor(r.close),
            site: r.site,
          }
          break
      }
      memo.set(r, copy)
      if (copy !== r && r.owner !== undefined) copy.owner = cloneValue(r.owner)
      return copy
    }

    // An async generator's queue entry, reached from the generator's queue or a run's own requests (`Frame.pending`,
    // an `awaitReturn` reaction). A copied generator's entries are copies (one per entry, through the memo, so its
    // queue and its runs reach the same one). A generator the shots share keeps its own; a run's copy names the same
    // request, with this shot's resolving functions.
    const cloneEntry = (generator: GeneratorObj, entry: GeneratorEntry): GeneratorEntry => {
      const existing = memo.get(entry)
      if (existing !== undefined) return existing as GeneratorEntry
      const shared = cloneValue(generator) === generator
      const copy = { request: entry.request, resolving: entry.resolving }
      memo.set(entry, copy)
      if (!shared) copy.request = cloneRequest(entry.request)
      copy.resolving = cloneValue(entry.resolving)
      return copy
    }

    // A run's own requests (see `Frame.pending`). A copied generator's queue is already the shot's own, so the run
    // keeps copies of just its own. A run in progress (`inFlight`) on a generator the shots share also takes the
    // requests queued on the generator now: their promises are the template's, so the shot answers its own copies.
    const clonePending = (
      generator: GeneratorObj,
      pending: ReadonlyArray<GeneratorEntry> | undefined,
      inFlight: boolean,
    ): Array<GeneratorEntry> | undefined => {
      const own = pending === undefined ? [] : [...pending]
      if (inFlight && cloneValue(generator) === generator) {
        const mine = new Set(own.map((entry) => entry.request))
        for (const entry of generator.queue) if (!mine.has(entry.request)) own.push(entry)
      }
      if (pending === undefined && own.length === 0) return undefined
      return own.map((entry) => cloneEntry(generator, entry))
    }

    const cloneRequest = (request: GeneratorRequest): GeneratorRequest => {
      const existing = memo.get(request)
      if (existing !== undefined) return existing as GeneratorRequest
      const copy = { kind: request.kind, value: request.value }
      memo.set(request, copy)
      copy.value = cloneValue(request.value)
      return copy
    }

    // A cursor is a built-in iterator's position (a class instance) or a program iterator record (a plain object).
    const cloneCursor = (cursor: Cursor): Cursor => {
      if (cursor instanceof Position) return cloneValue(cursor)
      const existing = memo.get(cursor)
      if (existing !== undefined) return existing as Cursor
      const copy: CustomIterator = {
        iterator: cloneValue(cursor.iterator),
        next: cloneValue(cursor.next),
        asynchronous: cursor.asynchronous,
      }
      memo.set(cursor, copy)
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
            ...(job.handlerEnv !== undefined ? { handlerEnv: cloneValue(job.handlerEnv) } : {}),
          }
        case "thenable-get":
          return {
            kind: "thenable-get",
            promise: cloneValue(job.promise),
            thenable: cloneValue(job.thenable),
            ...(job.handlerEnv !== undefined ? { handlerEnv: cloneValue(job.handlerEnv) } : {}),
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
      // A running generator body (not one suspended in its generator). An async one answers requests: see
      // `clonePending`. One whose generator the shots share is the generator's body again when the shot runs.
      const generator = frame.mode === Mode.GENERATOR ? frame.target : undefined
      if (generator instanceof GeneratorObj) {
        const running = generator.frame !== frame
        if (generator.asynchronous) copy.pending = clonePending(generator, frame.pending, running)
        if (running && copy.target === generator) runningShared.add(generator)
      }
      return copy
    }

    const clonedFrames = frames.map((f) => cloneFrame(f))
    const clonedExtra = extraRoots === undefined ? [] : extraRoots.map((x) => cloneValue(x))
    drainQueued()
    for (const [source, cursor] of cursors) sink.track(source instanceof MapObj ? source.map : source.set, cursor)
    return { frames: clonedFrames, extra: clonedExtra, worldMap, remap: remapWorld, running: [...runningShared] }
  } finally {
    setActiveWorld(prevWorld)
  }
}

// --- Active Handler Stack / Async Scope Helpers ---

/** Collects the active `Mode.HANDLE` frames below `endExclusive` as an immutable `HandlerEnv` chain. */
export const captureHandlerEnv = (
  vm: Vm,
  endExclusive: number,
  innerPromise: PromiseObj | undefined,
): HandlerEnv | undefined => {
  let env: HandlerEnv | undefined = undefined
  for (let i = 0; i < endExclusive; i++) {
    const f = vm.frames[i]!
    if (f.mode === Mode.HANDLE) {
      const t = f.target as HandlerTarget
      env = new HandlerEnv(t.spec, t.worldId, env, t.asyncSettling, t.asyncInner ?? innerPromise)
    }
  }
  return env
}

const isHandlerSpecActiveOnStack = (vm: Vm, spec: HandlerSpec): boolean => {
  for (let i = 0; i < vm.frames.length; i++) {
    const f = vm.frames[i]!
    if (f.mode === Mode.HANDLE && (f.target as HandlerTarget).spec === spec) return true
  }
  return false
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
    if (isHandlerSpecActiveOnStack(vm, item.spec)) continue
    const prevWorld = vm.activeWorld
    const target = new HandlerTarget(
      item.spec,
      item.worldId,
      prevWorld,
      vm.scheduler.activeDelimited,
      item.asyncSettling,
      item.asyncInner,
      true,
    )
    const f = vm.pushInternal(markerCode, [undefined], undefined, Mode.HANDLE, target)
    f.pc = markerReturnPc
    f.sp = markerCode.locals
    f.regs[f.sp++] = undefined
    vm.setWorld(item.worldId)
  }
}

/** Re-installs `HandlerEnv` marker frames for a `.then()`/`.catch()`/`.finally()` callback settling `settlingTarget`. */
export const restoreHandlerEnvOnCallback = (vm: Vm, env: HandlerEnv, settlingTarget: SettlingTarget): void => {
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
    if (isHandlerSpecActiveOnStack(vm, item.spec)) continue
    const prevWorld = vm.activeWorld
    const target = new HandlerTarget(
      item.spec,
      item.worldId,
      prevWorld,
      vm.scheduler.activeDelimited,
      settlingTarget,
      undefined,
      true,
    )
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

const resolveOpArg = (
  opVal: Value,
): {
  readonly key: string
  readonly name: string
  readonly named: boolean
  readonly lexical: boolean
  readonly obj: EffectOpObj | undefined
} => {
  if (opVal instanceof EffectOpObj) {
    return { key: opVal.key, name: opVal.name, named: opVal.named, lexical: !opVal.named, obj: opVal }
  }
  if (typeof opVal === "string") {
    return { key: opVal, name: opVal, named: true, lexical: false, obj: undefined }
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
      if (name.startsWith(LEXICAL_KEY_PREFIX)) {
        throw typeError("Effect operation names cannot start with the reserved lexical capability prefix.", site)
      }
      const key = named ? name : `${LEXICAL_KEY_PREFIX}${crypto.randomUUID()}`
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
      const target = new HandlerTarget(spec, worldId, parentWorld, vm.scheduler.activeDelimited, asyncSettling)
      vm.setWorld(worldId)
      vm.pushInternal(internalCode("$vmHandleMarker"), [bodyFn], site ?? callerFrame.origin, Mode.HANDLE, target)
      return 1
    }
    case "Effect.perform": {
      const opVal = slots[0] as Value
      const arg = slots[1] as Value
      const isTuple = Boolean(slots[2])
      return execPerform(vm, callerFrame, opVal, arg, isTuple, site)
    }
    case "Effect.resume": {
      const k = slots[0] as ContinuationObj
      const val = slots[1] as Value
      const shallowOverride = slots[2] as boolean
      const skipHooks = Boolean(slots[3])
      const asThrow = Boolean(slots[4])
      return execResumeContinuation(vm, callerFrame, k, val, shallowOverride, asThrow, skipHooks, site)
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
      const name =
        opts instanceof Obj && typeof get(opts, "name") === "string" ? (get(opts, "name") as string) : "resource"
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
      if (k.spec.oneShot) {
        throw typeError(`Cannot clone one-shot continuation for '${k.opName}'.`, site)
      }
      for (const g of k.guards) {
        if (!g.released && g.oneShotOnly && g.onFork === undefined) {
          throw typeError(`Cannot clone continuation holding one-shot resource '${g.name}'.`, site)
        }
      }
      const newWorld = vm.allocateWorld(vm.activeWorld)
      const cloned = cloneWorldGraph(vm, k.frames, k.worldId, newWorld, {
        extraParents: k.worldParents,
        isolate: k.spec.isolate,
        extraRoots: [k.savedDelimited, k.guards, k.asyncSettling],
        template: true,
      })
      const owners = k.guards.map((g, i) => cloned.remap(guardOwnerOf(k, i)))
      const cont = new ContinuationObj(
        vm.ctx.builtins.Continuation,
        cloned.frames,
        k.markerCode,
        k.markerPc,
        k.markerSp,
        k.spec,
        newWorld,
        collectWorldSubtreeParents(newWorld, vm.worldParents),
        k.opName,
        cloned.extra[0] as DelimitedSchedulerObj | undefined,
        cloned.extra[2] as SettlingTarget | undefined,
        k.asyncInner,
        cloned.extra[1] as Array<ResourceGuardObj>,
        k.shotState,
        k.asyncChained,
        owners,
      )
      callerFrame.regs[callerFrame.sp++] = cont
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

const unwrapHostArg = (arg: Value, isTuple: boolean): Value => {
  if (!isTuple || !(arg instanceof Arr)) return arg
  if (arg.items.length === 0) return undefined
  if (arg.items.length === 1) return arg.items[0]
  return arg
}

const wrapGuestArg = (vm: Vm, arg: Value, isTuple: boolean): Value => {
  if (!isTuple || !(arg instanceof Arr)) return arg
  const box = new Obj(vm.ctx.builtins.Object)
  define(box, "$effTuple", true)
  define(box, "args", arg)
  return box
}

const execPerform = (
  vm: Vm,
  callerFrame: Frame,
  opVal: Value,
  arg: Value,
  isTuple: boolean,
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
      const m = target.spec.match(op.key, op.lexical)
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
      const hostArg = unwrapHostArg(arg, isTuple)
      const fullHostHandler = vm.ctx.hostEffectHandlers.get(op.name)
      if (fullHostHandler !== undefined) {
        const crossed =
          vm.ctx.hosts !== undefined ? vm.ctx.hosts.toHost([hostArg], `effect:${op.name}`, [], undefined)[0] : hostArg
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
        return vm.invokeHostEffect(callerFrame, hostEffect, [hostArg], op.name, site)
      }
    }
    const err = createErrorValue(vm.ctx.builtins.Error, `Unhandled effect: ${op.name}`)
    define(err, "name", "UnhandledEffectError", hidden)
    define(err, "effect", op.name, hidden)
    throw new Throw(err)
  }

  const markerFrame = vm.frames[hIdx]!
  const target = markerFrame.target as HandlerTarget

  // Collect all active resource guards inside this handler's world subtree, with the world each is registered under
  // (its logical owner, which for a guard shared by an `isolate: false` shot is not the world it was made in). A shared
  // guard is registered once per shot that resumed it, so it can appear under several worlds here: its owner is the
  // one on the performing code's own world path (the deepest such), since that is the shot actually running. An
  // earlier shot's registration (or the world the guard was first made in) would place the guard outside this shot's
  // handlers once the continuation resumes, and a later capture by them would miss it.
  const performerWorld = vm.activeWorld
  const worldDepth = (w: number): number => {
    let depth = 0
    for (let cur: number | undefined = w; cur !== undefined && cur !== 0 && depth < 4096; depth++) {
      cur = vm.worldParents.get(cur)
    }
    return depth
  }
  const activeGuards: Array<ResourceGuardObj> = []
  const activeOwners: Array<number> = []
  const ownerOnPath: Array<boolean> = []
  for (const [w, guards] of vm.worldGuards) {
    if (!isWorldInSubtree(w, target.worldId, vm.worldParents)) continue
    const onPath = isWorldInSubtree(performerWorld, w, vm.worldParents)
    for (const g of guards) {
      if (g.released) continue
      const i = activeGuards.indexOf(g)
      if (i < 0) {
        activeGuards.push(g)
        activeOwners.push(w)
        ownerOnPath.push(onPath)
      } else if (onPath && (!ownerOnPath[i] || worldDepth(w) > worldDepth(activeOwners[i]!))) {
        activeOwners[i] = w
        ownerOnPath[i] = true
      }
    }
  }

  // Capture current delimited scheduler before restoring outer handler's delimited scheduler!
  const capturedDelimited = vm.scheduler.activeDelimited
  vm.scheduler.activeDelimited = target.savedDelimited

  // Splice the delimited continuation frames above the marker frame.
  const rawSlice = vm.frames.splice(hIdx + 1)
  for (const f of rawSlice) {
    if (f.counted) vm.depth--
  }

  // Pop the marker frame itself so the handler clause executes in the enclosing handler's dynamic scope.
  vm.frames.pop()
  if (markerFrame.counted) vm.depth--
  vm.setWorld(target.parentWorldId)

  // Snapshot the slice (and its active delimited scheduler + active guards) into an immutable template world.
  const templateWorld = vm.allocateWorld(target.parentWorldId)
  const snap = cloneWorldGraph(vm, rawSlice, target.worldId, templateWorld, {
    isolate: target.spec.isolate,
    // The answer target goes through the same memo: when the frames' promise chain reaches it (a `.then` callback's
    // derived promise, made inside the handler), the template's copy is the one each shot replaces.
    extraRoots: [capturedDelimited, activeGuards, target.asyncSettling],
    template: true,
    liveAnswer: target.asyncSettling instanceof Resolving ? target.asyncSettling.promise : undefined,
  })
  const guardOwners = activeOwners.map((w) => snap.remap(w))
  const worldParents = collectWorldSubtreeParents(templateWorld, vm.worldParents)

  const continuation = new ContinuationObj(
    vm.ctx.builtins.Continuation,
    snap.frames,
    markerFrame.code,
    target.fromAsyncWake ? findMarkerReturnPc(markerFrame.code) - 1 : markerFrame.pc,
    target.fromAsyncWake ? markerFrame.code.locals : markerFrame.sp,
    target.spec,
    templateWorld,
    worldParents,
    op.name,
    snap.extra[0] as DelimitedSchedulerObj | undefined,
    snap.extra[2] as SettlingTarget | undefined,
    target.asyncInner,
    snap.extra[1] as Array<ResourceGuardObj>,
    { count: 0 },
    // Performed in an async job: the frames' cloned promise chain leads on to the body's answer (see `chained`).
    (target.fromAsyncWake || target.chained) && target.asyncSettling !== undefined,
    guardOwners,
  )

  const guestArg = wrapGuestArg(vm, arg, isTuple)
  const clauseArgs: Array<Value> = matched!.wildcard ? [guestArg, continuation, op.obj ?? op.name] : [guestArg, continuation]

  // If this Mode.HANDLE was re-installed on a woken async job or .then() callback, settle the outer target directly!
  if (target.fromAsyncWake && target.asyncSettling !== undefined) {
    const settleTarget = new AsyncOpClauseTarget(target.asyncSettling)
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

/** The world guard `i` of `k` belongs to (see `ContinuationObj.guardOwners`); a record without owners uses its own. */
const guardOwnerOf = (k: ContinuationObj, i: number): number =>
  (k.guardOwners as ReadonlyArray<number> | undefined)?.[i] ?? k.guards[i]!.world

const findInnermostHandleWorld = (frames: ReadonlyArray<Frame>, fallback: number): number => {
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]!
    if (f.mode === Mode.HANDLE) return (f.target as HandlerTarget).worldId
  }
  return fallback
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
  if (k.spec.oneShot && k.shotState.count > 0) {
    throw typeError(`Continuation for effect '${k.opName}' is one-shot and has already been resumed.`, site)
  }
  // Enforce linear/affine resource guards using `k.shotState` (shared across `k.clone()`, independent of branch releases!).
  if (!skipHooks && k.guards.length > 0 && k.shotState.count > 0) {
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
      define(info, "shot", k.shotState.count + 1)
      vm.pushInternal(
        internalCode("$vmForkResume"),
        [new Arr(vm.ctx.builtins.Array, forkHooks), info, k, val, shallowOverride, asThrow],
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
  k.shotState.count++

  const parentWorld = vm.activeWorld
  const branchWorld = vm.allocateWorld(parentWorld)
  const prevDelimited = vm.scheduler.activeDelimited

  // Captured in an async job (after an `await` woke, or in a `.then` callback): the frames' promise chain runs on
  // through the callers awaiting them to the handled body, which settles the handler's answer target. This shot clones
  // that whole chain with its own answer target in place of the handler's, so every shot runs the callers' work after
  // their `await`s and settles an answer of its own.
  const chained = k.asyncChained && k.asyncSettling !== undefined
  const rootMode = k.frames[0]?.mode
  const asyncRoot = rootMode === Mode.ASYNC || rootMode === Mode.SETTLE
  const shotOuter = chained || asyncRoot ? capability(vm.ctx, site) : undefined
  const cloned = cloneWorldGraph(vm, k.frames, k.worldId, branchWorld, {
    extraParents: k.worldParents,
    isolate: k.spec.isolate,
    extraRoots: [k.savedDelimited, k.guards],
    // The handler's answer target and its promise both become this shot's (a resumed shot's frames may already hold
    // the previous shot's answer promise to hand back).
    substitutions: chained
      ? k.asyncSettling instanceof Resolving
        ? [
            [k.asyncSettling, shotOuter],
            [k.asyncSettling.promise, shotOuter!.promise],
          ]
        : [[k.asyncSettling, shotOuter]]
      : undefined,
  })
  const clonedSlice = cloned.frames
  const clonedDelimited = cloned.extra[0] as DelimitedSchedulerObj | undefined
  const clonedGuards = cloned.extra[1] as Array<ResourceGuardObj>
  // A generator this shot shares, captured mid-body, runs this shot's copy of the body now: an earlier shot may have
  // left it suspended (at a later `yield`, with that shot's frame) or completed.
  for (const generator of cloned.running) {
    generator.state = "executing"
    generator.frame = undefined
  }

  // Register each active guard under the branch's copy of its logical owning world, so a handler inside this branch
  // still finds it when it captures. The owner is recorded on the continuation, not read off the guard: under
  // `isolate: false` the guard is shared and still carries the world it was first made in.
  for (let i = 0; i < clonedGuards.length; i++) {
    const g = clonedGuards[i]!
    if (g.released) continue
    const owner = cloned.remap(guardOwnerOf(k, i))
    const list = vm.worldGuards.get(owner)
    if (list === undefined) vm.worldGuards.set(owner, [g])
    else if (!list.includes(g)) list.push(g)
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

  let shotInner: PromiseObj | undefined
  const rootFrame = clonedSlice[0]
  if (chained) {
    // The root frame already handed its answer to its caller before the capture: hand this shot's answer to the marker
    // instead, the moment the root frame returns or awaits.
    if (rootFrame !== undefined && rootFrame.answer === undefined) rootFrame.answer = shotOuter!.promise
  } else if (asyncRoot && rootFrame !== undefined) {
    // An async body (or settling callback) that has not awaited yet: an INDEPENDENT promise + resolving per shot, so
    // multi-shot async resumes never collide on the same answer promise.
    const innerRes = capability(vm.ctx, site)
    shotInner = innerRes.promise
    rootFrame.target = innerRes
    rootFrame.answer = shotInner
  }

  const target = new HandlerTarget(
    activeSpec,
    branchWorld,
    parentWorld,
    prevDelimited,
    shotOuter,
    shotInner,
    false,
    chained,
  )
  const marker = vm.pushInternal(k.markerCode, [undefined], site ?? callerFrame.origin, Mode.HANDLE, target)
  marker.pc = k.markerPc
  marker.sp = k.markerSp
  // Set active world to the innermost active nested handler inside `clonedSlice` (preserves nested isolation!).
  vm.setWorld(findInnermostHandleWorld(clonedSlice, branchWorld))
  vm.scheduler.activeDelimited = clonedDelimited

  for (const f of clonedSlice) {
    if (f.counted) vm.depth++
    vm.frames.push(f)
  }

  const top = clonedSlice[clonedSlice.length - 1]!
  if (asThrow) {
    vm.unwind(new Throw(val))
    return 1
  }

  top.regs[top.sp++] = val
  top.pc++
  return 1
}

/**
 * Aborts a suspended continuation `k`: marks it aborted, unwinds every pending `finally` block along `k`'s
 * call stack (skipping user `catch` blocks), and invokes any registered resource `onAbort` hooks even if a
 * `finally` block returns or throws.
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

  const parentWorld = vm.activeWorld
  const abortWorld = vm.allocateWorld(parentWorld)
  const prevDelimited = vm.scheduler.activeDelimited
  const cloned = cloneWorldGraph(vm, k.frames, k.worldId, abortWorld, {
    extraParents: k.worldParents,
    isolate: k.spec.isolate,
    extraRoots: [k.savedDelimited, k.guards],
    // An aborted branch only unwinds: awaits in its promise chain may never wake, so they are not parked as live.
    template: true,
  })
  const clonedSlice = cloned.frames

  // The barrier holds the branch's own guards (the ones the unwound `finally` blocks see), so a guard a `finally`
  // releases is seen as released here and its `onAbort` hook does not run.
  const barrier = new AbortBarrierTarget(parentWorld, prevDelimited, cloned.extra[1] as Array<ResourceGuardObj>, reason)
  const marker = vm.pushInternal(k.markerCode, [undefined], site ?? callerFrame.origin, Mode.ABORT_BARRIER, barrier)
  marker.pc = findMarkerReturnPc(k.markerCode) - 1
  marker.sp = k.markerCode.locals
  vm.setWorld(abortWorld)
  vm.scheduler.activeDelimited = cloned.extra[0] as DelimitedSchedulerObj | undefined

  for (const f of clonedSlice) {
    if (f.counted) vm.depth++
    vm.frames.push(f)
  }

  vm.unwind(new ContinuationAbort(reason))
  return 1
}

/**
 * Releases the barrier's guards that have no `onAbort` hook, and reports whether a held guard has one: those are
 * released one at a time by `$vmRunAbortGuards`, each just before its hook runs.
 */
const settleAbortGuards = (guards: ReadonlyArray<ResourceGuardObj>): boolean => {
  let hooks = false
  for (const g of guards) {
    if (g.released) continue
    if (g.onAbort === undefined) g.released = true
    else hooks = true
  }
  return hooks
}

/** Called from `Vm.execReturnSlow` when a `finally` inside `k.abort()` executes an explicit `return`. */
export const handleAbortBarrierReturn = (vm: Vm, frame: Frame): boolean => {
  const barrier = frame.target as AbortBarrierTarget
  vm.frames.pop()
  vm.setWorld(barrier.parentWorldId)
  vm.scheduler.activeDelimited = barrier.savedDelimited
  vm.release(frame)

  if (settleAbortGuards(barrier.guards)) {
    vm.pushInternal(
      internalCode("$vmRunAbortGuards"),
      [new Arr(vm.ctx.builtins.Array, [...barrier.guards]), barrier.reason],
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

/** Called from `Vm.unwind` when a `ContinuationAbort` (or an error thrown by a `finally`) reaches `Mode.ABORT_BARRIER`. */
export const handleAbortBarrierUnwind = (vm: Vm, frame: Frame, error: unknown): boolean => {
  const barrier = frame.target as AbortBarrierTarget
  vm.setWorld(barrier.parentWorldId)
  vm.scheduler.activeDelimited = barrier.savedDelimited
  vm.release(frame)

  const hooks = settleAbortGuards(barrier.guards)

  // If a `finally` block threw a real user error, STILL run remaining resource `onAbort` hooks, then rethrow the error!
  if (!(error instanceof ContinuationAbort)) {
    if (hooks) {
      const errVal = error instanceof Throw ? error.value : error instanceof PendingThrow ? error.value : error
      vm.pushInternal(
        internalCode("$vmRunAbortGuardsAndRethrow"),
        [new Arr(vm.ctx.builtins.Array, [...barrier.guards]), barrier.reason, errVal as Value],
        frame.origin,
        Mode.CALLER,
      )
      return true
    }
    return false
  }

  if (hooks) {
    vm.pushInternal(
      internalCode("$vmRunAbortGuards"),
      [new Arr(vm.ctx.builtins.Array, [...barrier.guards]), barrier.reason],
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
  vm.scheduler.activeDelimited = target.savedDelimited

  // A chained async shot: its cloned promise chain settles the shot's answer, which is what `v` is; hand it on.
  if (target.chained) {
    const caller = vm.frames[vm.frames.length - 1]
    if (caller !== undefined) {
      caller.regs[caller.sp++] = v
      caller.pc++
      return true
    }
    return false
  }

  // Woken async handler frame: inner async frame already settled its promise; nothing to deliver to a caller.
  if (target.fromAsyncWake) {
    return vm.frames.length > 0
  }

  // Async `bodyFn` (or resumed async shot) returned its inner `PromiseObj`: wire settlement -> outer promise!
  if (target.asyncSettling instanceof Resolving && v instanceof PromiseObj) {
    const outer = target.asyncSettling
    const spec = target.spec
    const inner = v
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

/** Called from `Vm.unwind` when an uncaught error reaches a `Mode.HANDLE` marker frame. */
export const handleEffectUnwind = (vm: Vm, frame: Frame, error: unknown, interrupted: boolean): boolean => {
  const target = frame.target as HandlerTarget
  vm.setWorld(target.parentWorldId)
  vm.scheduler.activeDelimited = target.savedDelimited
  vm.release(frame)

  if (interrupted) {
    if (target.asyncSettling !== undefined && !(error instanceof ContinuationAbort)) {
      target.asyncSettling.reject(error)
    }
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

// --- Authenticated, Validated, Transitive-Unit Delimited Continuation Serialization ---

const CONTINUATION_FORMAT = "effscript-continuation-v3"
const MAX_CONTINUATION_BYTES = 2 * 1024 * 1024
const MAX_CONTINUATION_RECORDS = 50_000

type SerializedContinuation = {
  readonly format: typeof CONTINUATION_FORMAT
  /** Full transitive compilation units (`unitHash -> CodeJson[]`) so `Op.CLOSURE` always resolves child functions. */
  readonly units: Readonly<Record<string, ReadonlyArray<CodeJson>>>
  readonly roots: ReadonlyArray<Encoded>
  readonly records: ReadonlyArray<CodecRecord>
}

/**
 * `k.toBytes()`: the continuation, its frames' compilation units and its object graph, sealed with the runtime's
 * continuation key (see `seal.ts`). The writer enforces the reader's limits, so it never emits bytes the reader refuses.
 */
export const serializeContinuation = (vm: Vm, k: ContinuationObj): Uint8Array => {
  const ctx = vm.ctx
  const names = ctx.intrinsics
  const bundledUnits: Record<string, ReadonlyArray<CodeJson>> = {}
  const unitHashBySource = new Map<string, string>()
  const internals = new Map<unknown, string>()
  for (const [name, value] of vm.intrinsics) if (!(value instanceof Obj)) internals.set(value, name)

  if (k.frames.length === 0 || k.frames.length > MAX_CALL_DEPTH) {
    throw rangeError(`Continuation for '${k.opName}' has ${k.frames.length} frames, which is more than can be restored.`)
  }

  const registerUnit = (code: Code): readonly [string, number] => {
    const srcId = code.source.id
    let uHash = unitHashBySource.get(srcId)
    if (uHash === undefined) {
      const unitCodes = vm.sourceCodes.get(srcId) ?? [code]
      uHash = hashCodeUnit(unitCodes)
      unitHashBySource.set(srcId, uHash)
      if (!(uHash in bundledUnits)) {
        bundledUnits[uHash] = unitCodes.map((c) => ({
          ...codeToJson(c),
          source: { id: `unit:${uHash}`, hash: uHash },
          sites: [],
        }))
      }
    }
    return [uHash, code.index] as const
  }

  const encoded = encode([k], {
    nameOf: (value) => names.nameOf(value),
    unchanged: () => true,
    anchorOf: () => undefined,
    nodeId: () => undefined,
    lost: [],
    strict: false,
    hosts: ctx.hosts,
    specs: continuationOnlySpecs(),
    external: (value): Json | undefined => {
      if (value === HOLE) return "hole"
      if (value === vm.scheduler) return "sched"
      if (typeof value === "symbol" || value instanceof Obj) return undefined
      if (value instanceof Code) {
        if (value.source.id === "@prelude" || value.source.id === "@vm-internal") {
          return ["builtin-code", value.source.id, value.index]
        }
        const [uHash, index] = registerUnit(value)
        return ["unit-code", uHash, index]
      }
      const internal = internals.get(value)
      if (internal !== undefined) return ["intrinsic", internal]
      if (typeof value === "object" && value !== null && "type" in value && "start" in value && "end" in value) {
        return "no-site"
      }
      return undefined
    },
  })

  if (encoded.records.length > MAX_CONTINUATION_RECORDS) {
    throw rangeError(
      `Continuation for '${k.opName}' holds ${encoded.records.length} objects; at most ${MAX_CONTINUATION_RECORDS} can be serialized.`,
    )
  }
  const payload: SerializedContinuation = {
    format: CONTINUATION_FORMAT,
    units: bundledUnits,
    roots: encoded.roots,
    records: encoded.records,
  }
  const json = JSON.stringify(payload)
  // The reader's checks, run over exactly what it will read, so `toBytes()` never returns bytes `fromBytes()` refuses:
  // no record kind a continuation can't hold, and every bundled unit within the reader's bounds and hash.
  const refuse = (msg: string): never => {
    throw typeError(`Continuation for '${k.opName}' cannot be serialized: ${msg}`)
  }
  screenContinuationRecords(encoded.records, refuse)
  const writtenUnits = JSON.parse(JSON.stringify(bundledUnits)) as SerializedContinuation["units"]
  for (const [uHash, rawList] of Object.entries(writtenUnits)) readContinuationUnit(uHash, rawList, refuse)
  const bytes = new TextEncoder().encode(json)
  if (bytes.byteLength > MAX_CONTINUATION_BYTES) {
    throw rangeError(
      `Continuation for '${k.opName}' serializes to ${bytes.byteLength} bytes; at most ${MAX_CONTINUATION_BYTES} can be restored.`,
    )
  }
  return seal(ctx.continuationKey, CONTINUATION_FORMAT, bytes)
}

/**
 * Record kinds a continuation may not hold: references to live runtime machinery, and host values (a host function's
 * results with `snapshot` hooks), which only a full snapshot of the run that made them can restore.
 */
const FORBIDDEN_RECORD_TYPES: ReadonlySet<string> = new Set([
  "@",
  "HostFunction",
  "HostValue",
  "HostCall",
  "Interpreter",
  "Protector",
  "HostNamespace",
  "Vm",
  "VmScheduler",
  "HostCalls",
])

/** Refuses records a continuation can't hold (see `FORBIDDEN_RECORD_TYPES`); the writer and the reader both run it. */
const screenContinuationRecords = (records: ReadonlyArray<unknown>, fail: (msg: string) => never): void => {
  for (let i = 0; i < records.length; i++) {
    const rec = records[i] as { t?: unknown; a?: unknown } | null
    if (typeof rec !== "object" || rec === null || Array.isArray(rec) || typeof rec.t !== "string") {
      fail(`record ${i} is malformed.`)
    }
    if (FORBIDDEN_RECORD_TYPES.has(rec.t)) {
      fail(`record ${i} uses forbidden type '${rec.t}' in continuation payload.`)
    }
    if (rec.t === "Map" && rec.a !== undefined) {
      fail(`record ${i} attempts to target an anchored Map in continuation payload.`)
    }
  }
}

/**
 * A bundled compilation unit as the reader sees it: decoded from its JSON, structurally validated, and checked against
 * the content hash it is filed under. The writer runs the same function over what it is about to seal.
 */
const readContinuationUnit = (uHash: string, rawList: unknown, fail: (msg: string) => never): ReadonlyArray<Code> => {
  if (!Array.isArray(rawList)) fail(`unit ${uHash} is not a list.`)
  const srcId = `unit:${uHash}`
  const unitCodes = rawList.map((json) => {
    if (typeof json !== "object" || json === null || Array.isArray(json)) fail("malformed code entry.")
    let code: Code
    try {
      code = codeFromJson(json as CodeJson, undefined as never)
    } catch (err) {
      fail(`malformed code entry (${err instanceof Error ? err.message : String(err)}).`)
    }
    ;(code as { source: { id: string; hash: string } }).source = { id: srcId, hash: uHash }
    return code
  })
  validateCodeUnit(unitCodes, fail)
  if (hashCodeUnit(unitCodes) !== uHash) {
    fail(`content hash mismatch for compilation unit ${uHash}.`)
  }
  return unitCodes
}

const isWorldId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/**
 * Restores `k.toBytes()` output, atomically:
 * - The envelope must authenticate under this runtime's continuation key; nothing is parsed before it does.
 * - Bounded payload & record count; zero writable runtime anchors, no host decode hooks, restricted class specs.
 * - Full bytecode validation and content-hash check on every imported unit, and every decoded `Frame` checked.
 * - Lexical effect ops must be well-formed capabilities, and named ops consistent (`key === name`).
 * - Donor world ids are remapped into fresh receiver worlds from the donor's own ancestry record.
 * - Everything is staged: code caches, worlds, and scheduler counters change only once all of it passed.
 */
export const deserializeContinuation = (vm: Vm, sealed: Uint8Array): ContinuationObj => {
  const fail: (msg: string) => never = (msg) => {
    throw new SnapshotError(`Invalid continuation: ${msg}`)
  }
  if (sealed.byteLength > MAX_CONTINUATION_BYTES + SEAL_OVERHEAD) fail("payload exceeds maximum size limit.")
  const opened = openSealed(vm.ctx.continuationKey, CONTINUATION_FORMAT, sealed)
  if (!opened.ok) fail(opened.reason)
  const bytes = opened.payload
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch (err) {
    fail(`not valid UTF-8 JSON (${String(err)}).`)
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as SerializedContinuation).format !== CONTINUATION_FORMAT
  ) {
    fail("unsupported or malformed continuation format.")
  }
  const payload = parsed as SerializedContinuation
  if (!Array.isArray(payload.roots) || payload.roots.length !== 1 || !Array.isArray(payload.records)) {
    fail("malformed roots or records.")
  }
  if (payload.records.length > MAX_CONTINUATION_RECORDS) {
    fail("record count exceeds maximum limit.")
  }
  if (typeof payload.units !== "object" || payload.units === null || Array.isArray(payload.units)) {
    fail("malformed units table.")
  }

  // Stage 1: Parse & validate all imported compilation units into a STAGING map (do NOT mutate `vm` yet!).
  const stagedUnits = new Map<string, ReadonlyArray<Code>>()
  for (const [uHash, rawList] of Object.entries(payload.units)) {
    const srcId = `unit:${uHash}`
    const existing = vm.sourceCodes.get(srcId)
    if (existing !== undefined) {
      if (!Array.isArray(rawList)) fail(`unit ${uHash} is not a list.`)
      stagedUnits.set(uHash, existing)
      continue
    }
    stagedUnits.set(uHash, readContinuationUnit(uHash, rawList, fail))
  }

  // Stage 1.5: Pre-screen records so payloads can NEVER mutate live intrinsics, anchors, or host bridges!
  screenContinuationRecords(payload.records, fail)

  // Stage 2: Decode the graph with ZERO writable runtime anchors, no host decode hooks, and restricted specs!
  const ctx = vm.ctx
  const preludeCodes = compiledPrelude().codes
  const internalCodes = getInternalPrelude().codes
  const badOps: Array<string> = []

  let decoded: ReadonlyArray<unknown>
  try {
    decoded = decode(
      { roots: payload.roots, records: payload.records },
      {
        named: (name) => ctx.intrinsics.valueOf(name),
        anchor: () => undefined,
        node: () => undefined,
        interruption: () => new Interruption(),
        hosts: undefined,
        specs: continuationOnlySpecs((op) => {
          const problem = effectOpProblem(op)
          if (problem !== undefined) badOps.push(problem)
        }),
        external: (data) => {
          if (data === "hole") return HOLE
          if (data === "sched") return vm.scheduler
          // A source site is not carried across: it decodes to no site.
          if (data === "no-site") return EXTERNAL_UNDEFINED
          if (!Array.isArray(data)) return undefined
          if (data[0] === "intrinsic" && typeof data[1] === "string") {
            const v = vm.intrinsics.get(data[1])
            return v instanceof Obj ? undefined : v
          }
          if (data[0] === "builtin-code" && typeof data[1] === "string" && typeof data[2] === "number") {
            return data[1] === "@vm-internal" ? internalCodes[data[2]] : preludeCodes[data[2]]
          }
          if (data[0] === "unit-code" && typeof data[1] === "string" && typeof data[2] === "number") {
            return stagedUnits.get(data[1])?.[data[2]]
          }
          return undefined
        },
      },
    )
  } catch (err) {
    if (err instanceof SnapshotError) throw err
    fail(`could not be decoded (${err instanceof Error ? err.message : String(err)}).`)
  }
  if (badOps.length > 0) fail(badOps[0]!)

  const k = decoded[0]
  if (!(k instanceof ContinuationObj)) {
    fail("root value is not a Continuation.")
  }

  // Stage 3: Validate the continuation and every captured Frame before staging the import!
  if (!Array.isArray(k.frames) || k.frames.length === 0 || k.frames.length > MAX_CALL_DEPTH) {
    fail("continuation frame stack is invalid.")
  }
  for (const frame of k.frames) {
    if (!(frame instanceof Frame) || !(frame.code instanceof Code)) fail("invalid frame in continuation.")
    if (frame.pc < 0 || frame.pc >= frame.code.code.length) fail("frame pc out of range.")
    if (frame.sp < frame.code.locals || frame.sp > frame.code.locals + frame.code.maxStack) {
      fail("frame sp out of range.")
    }
  }
  const markerCode = internalCode("$vmHandleMarker")
  if (k.markerCode !== markerCode) fail("continuation marker is not a handler marker.")
  if (!Number.isSafeInteger(k.markerPc) || k.markerPc < 0 || k.markerPc >= markerCode.code.length) {
    fail("marker pc out of range.")
  }
  if (!Number.isSafeInteger(k.markerSp) || k.markerSp < markerCode.locals || k.markerSp > markerCode.locals + markerCode.maxStack) {
    fail("marker sp out of range.")
  }
  if (!(k.spec instanceof HandlerSpec)) fail("continuation handler spec is invalid.")
  if (typeof k.opName !== "string") fail("continuation op name is invalid.")
  if (k.aborted !== false) fail("an aborted continuation cannot be restored.")
  if (!isCount(k.used) || typeof k.shotState !== "object" || k.shotState === null || !isCount(k.shotState.count)) {
    fail("continuation shot counts are invalid.")
  }
  if (!isWorldId(k.worldId) || k.worldId === 0) fail("continuation world is invalid.")
  if (!Array.isArray(k.worldParents)) fail("continuation world ancestry is invalid.")
  const donorParents = new Map<number, number>()
  for (const pair of k.worldParents as ReadonlyArray<unknown>) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isWorldId(pair[0]) || !isWorldId(pair[1]) || pair[0] === 0) {
      fail("continuation world ancestry is invalid.")
    }
    donorParents.set(pair[0], pair[1])
  }
  if (!Array.isArray(k.guards) || k.guards.some((g) => !(g instanceof ResourceGuardObj))) {
    fail("continuation resource guards are invalid.")
  }
  const guardOwners = k.guardOwners as unknown
  if (guardOwners !== undefined) {
    if (!Array.isArray(guardOwners) || guardOwners.length !== k.guards.length || !guardOwners.every(isWorldId)) {
      fail("continuation resource guard owners are invalid.")
    }
  }

  // Stage 4: Remap the donor's worlds (in the donor's own ancestry namespace) into fresh receiver worlds, staged, so a
  // failure here still leaves the VM untouched.
  const sink = new StagedCloneSink(vm)
  const freshRootWorld = sink.allocateWorld(vm.activeWorld)
  let remapped: ReturnType<typeof cloneWorldGraph>
  try {
    remapped = cloneWorldGraph(vm, k.frames, k.worldId, freshRootWorld, {
      donorParents,
      extraRoots: [k.savedDelimited, k.guards, k.asyncSettling, k.spec],
      sink,
      template: true,
    })
  } catch (err) {
    if (err instanceof SnapshotError) throw err
    fail(`could not be imported (${err instanceof Error ? err.message : String(err)}).`)
  }
  // Owners outside the donor subtree have no receiver world: those guards fall back to the world they were made in.
  const importedGuards = remapped.extra[1] as Array<ResourceGuardObj>
  const importedOwners = k.guards.map((_, i) => {
    const owner = (guardOwners as ReadonlyArray<number> | undefined)?.[i]
    const mapped = owner === undefined ? 0 : remapped.remap(owner)
    return mapped !== 0 ? mapped : importedGuards[i]!.world
  })
  const cont = new ContinuationObj(
    vm.ctx.builtins.Continuation,
    remapped.frames,
    k.markerCode,
    k.markerPc,
    k.markerSp,
    remapped.extra[3] as HandlerSpec,
    freshRootWorld,
    // Every staged world is inside the imported continuation's subtree: it is the continuation's ancestry record.
    sink.worlds.map(([child, parent]) => [child, parent] as const),
    k.opName,
    remapped.extra[0] as DelimitedSchedulerObj | undefined,
    remapped.extra[2] as SettlingTarget | undefined,
    undefined,
    importedGuards,
    { count: k.shotState.count },
    k.asyncChained === true,
    importedOwners,
  )
  // Shots taken before serialization still count (one-shot and fork enforcement read them).
  cont.used = k.used

  // Stage 5: Everything passed: commit staged code units, worlds, and scheduler counters at once.
  for (const [uHash, unitCodes] of stagedUnits) {
    const srcId = `unit:${uHash}`
    if (!vm.sourceCodes.has(srcId)) {
      vm.sourceCodes.set(srcId, unitCodes)
      for (const c of unitCodes) vm.codeByHash.set(c.contentHash, c)
    }
  }
  sink.commit()
  return cont
}

/** Why a decoded effect op is not one a runtime could have made, or undefined when it is well-formed. */
const effectOpProblem = (op: EffectOpObj): string | undefined => {
  if (typeof op.name !== "string" || op.name.length === 0 || typeof op.key !== "string" || typeof op.named !== "boolean") {
    return "effect op is malformed."
  }
  if (op.named) {
    if (op.key !== op.name || op.name.startsWith(LEXICAL_KEY_PREFIX)) return `named effect op '${op.name}' is inconsistent.`
    return undefined
  }
  if (!LEXICAL_KEY_PATTERN.test(op.key)) return `lexical effect op '${op.name}' is not a well-formed capability.`
  return undefined
}

const LEXICAL_KEY_PATTERN = /^\0eff-cap:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Restricted class specs safe for untrusted guest continuation deserialization (no Vm/VmScheduler/Interpreter/HostCalls). */
let frameResetProvider: ((frame: Frame) => void) | undefined
let fnResetProvider: ((fn: Fn) => void) | undefined
export const registerContinuationResetProviders = (
  restoreFrameFn: (frame: Frame) => void,
  restoreFnFn: (fn: Fn) => void,
): void => {
  frameResetProvider = restoreFrameFn
  fnResetProvider = restoreFnFn
}

const continuationOnlySpecs = (checkOp?: (op: EffectOpObj) => void): ReadonlyArray<ClassSpec> => [
  {
    name: "Frame",
    ctor: Frame,
    fields: [
      "fn",
      "code",
      "pc",
      "sp",
      "regs",
      "thisValue",
      "args",
      "mode",
      "target",
      "answer",
      "origin",
      "counted",
      "pending",
    ],
    view: (frame: Frame) => [
      frame.fn,
      frame.code,
      frame.pc,
      frame.sp,
      frame.regs.slice(0, frame.sp),
      frame.thisValue,
      frame.args,
      frame.mode,
      frame.target,
      frame.answer,
      frame.origin,
      frame.counted,
      frame.pending,
    ],
    reset: frameResetProvider as ((v: never) => void) | undefined,
  },
  {
    name: "Fn",
    ctor: Fn,
    fields: ["code", "cells", "home", "klass"],
    skip: ["length"],
    obj: true,
    constants: { tag: "Function" },
    reset: fnResetProvider as ((v: never) => void) | undefined,
  },
  { name: "ClassInfo", ctor: ClassInfo, fields: ["derived", "fields", "errorBase"] },
  { name: "VmInternalFn", ctor: VmInternalFn, fields: ["code", "boundArgs"] },
  { name: "Cell", ctor: Cell, fields: ["v", "world"] },
  { name: "CustomIter", ctor: CustomIter, fields: ["done", "rawGen", "iterator", "next"] },
  ...effectClassSpecs().map((spec) =>
    checkOp !== undefined && spec.name === "EffectOpObj"
      ? { ...spec, reset: (op: never) => checkOp(op as EffectOpObj) }
      : spec,
  ),
]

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
    fields: [
      "spec",
      "worldId",
      "parentWorldId",
      "savedDelimited",
      "asyncSettling",
      "asyncInner",
      "fromAsyncWake",
      "chained",
    ],
  },
  {
    name: "HandlerEnv",
    ctor: HandlerEnv,
    fields: ["spec", "worldId", "parent", "asyncSettling", "asyncInner"],
  },
  {
    name: "AsyncOpClauseTarget",
    ctor: AsyncOpClauseTarget,
    fields: ["settling"],
  },
  {
    name: "ContinuationAbort",
    ctor: ContinuationAbort,
    fields: ["reason"],
  },
  {
    name: "AbortBarrierTarget",
    ctor: AbortBarrierTarget,
    fields: ["parentWorldId", "savedDelimited", "guards", "reason"],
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
      "savedDelimited",
      "asyncSettling",
      "asyncInner",
      "guards",
      "shotState",
      "asyncChained",
      "guardOwners",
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
  add("$GuardTakeAbort", ([guard]) => {
    // Releases a still-held guard and gives its `onAbort` hook (once: a released guard gives none).
    if (!(guard instanceof ResourceGuardObj) || guard.released) return undefined
    guard.released = true
    return guard.onAbort
  })
  add("$ResumeDirect", ([k, val, shallow, asThrow]) =>
    new Push("Effect.resume", [k, val, Boolean(shallow), true, Boolean(asThrow)]),
  )
  add("$SerializeDirect", ([k]) => new Push("Effect.serialize", [k, true]))
  add("$DelimitedStart", () => new Push("Effect.delimitedStart", []))
  add("$DelimitedCount", ([sched]) => {
    const s = sched as DelimitedSchedulerObj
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
    // What an op prints as: a lexical op's key is its capability, so it never comes out as a string.
    ["toString", 0, (thisValue) => opSelf(thisValue, "toString").toString()],
    ["valueOf", 0, (thisValue) => opSelf(thisValue, "valueOf").toString()],
  ])
  defineAccessor(builtins.EffectOp, "name", (thisValue) => opSelf(thisValue, "name").name)
  defineAccessor(builtins.EffectOp, "key", (thisValue) => {
    const op = opSelf(thisValue, "key")
    return op.named ? op.name : `<lexical:${op.name}>`
  })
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
      call: (_, args) => new Push("Effect.perform", [args[0], args[1], false]),
    }),
    hidden,
  )
  define(
    effectObj,
    "_performTuple",
    native(builtins, {
      name: "_performTuple",
      length: 2,
      call: (_, args) => new Push("Effect.perform", [args[0], args[1], true]),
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
      call: (_, args) => new Push("Effect.serialize", [args[0], false]),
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
