import { AbortBarrierTarget, abortNext, abortSteps } from "./abort.js"
import { Code, type CodeJson, hashCodeUnit, unitFromJson, unitToJson, validateCodeUnit } from "./code.js"
import { openSealed, seal, SEAL_OVERHEAD } from "./runtime/seal.js"
import { PendingWork, type Task } from "./continuation-work.js"
import { chargeObject, inAllocationWorld, setActiveWorld } from "./world.js"
import { Cell, CodeFlags, EMPTY_CELLS, HOLE, Op, UnloadedCell } from "./opcodes.js"
import { getInternalPrelude, internalCode, VmIntrinsic } from "./prelude/internal.js"
import { compiledPrelude } from "./prelude/prelude.js"
import { type AstNode, type Diagnostic, HostFailure, Lost, PendingThrow, rangeError, sourceLocation, Throw, typeError } from "./runtime/model.js"
import type { Interpreter } from "./runtime/interpreter.js"
import { createErrorValue } from "./runtime/intrinsics.js"
import { fn, methods, native, receiver } from "./runtime/native.js"
import {
  Arguments,
  Arr,
  ArrayBufferObj,
  hostKind,
  TypedArrayObj,
  DataViewObj,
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
  frozen,
  type GeneratorEntry,
  GeneratorObj,
  get,
  HeadersObj,
  hidden,
  HostNamespace,
  IteratorObj,
  keys,
  LazyMembers,
  MapObj,
  Native,
  type NativeResult,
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
import { materialize } from "./runtime/errors.js"
import { capability } from "./runtime/promises.js"
import { type Completion, Convert, type GeneratorRequest, Interruption, Invoke, MAX_CALL_DEPTH, Prefetch, Push } from "./runtime/signals.js"
import { deleted, OrderedTable } from "./runtime/table.js"
import { Combination, type Job, Resolving, type Reaction } from "./scheduler.js"
import {
  type ClassSpec,
  decode,
  encode,
  type Encoded,
  EXTERNAL_UNDEFINED,
  type Json,
  type Record as CodecRecord,
  SnapshotError,
  walkGraph,
} from "./snapshot/codec.js"
import { CustomIter, eachLoopState, Frame, Mode, VmInternalFn, type Vm } from "./vm.js"
import { buildId, frameClassSpecs } from "./snapshot.js"
import { AsyncFromSyncIterator } from "./generators.js"
import { BufferObj } from "./stdlib/buffer.js"
import { TextDecoderObj } from "./stdlib/bytes.js"
import { AsyncFromSyncCloseTarget, FinallyTarget } from "./async.js"
import { ENTERED } from "./host.js"

/** Wildcard key in a handler object: catches any named effect not matched by a specific clause. */
export const WILDCARD_KEY = "*"

/** Built-in named operation emitted by delimited sub-schedulers whenever > 1 microtask is ready. */
export const SCHEDULE_OP_NAME = "Fx.Schedule"

/** Prefix for unforgeable lexical capability keys (paired with a 128-bit random UUID; plain strings can NEVER match it). */
const LEXICAL_KEY_PREFIX = "\0eff-cap:"

/** The unwind sentinel is also the state of a suspended cleanup activation. */
export class ContinuationAbort {
  start = 0
  done?: Resolving
  constructor(readonly reason: Value, readonly pc = -1, readonly generator?: GeneratorObj) {}
}

/**
 * First-class algebraic effect operation descriptor.
 *
 * - Lexical ops (`Fx.op("Choose")`) carry a 128-bit random unforgeable key (`\0eff-cap:<uuid>`), and plain
 *   string operands to `Fx.perform(...)` are NEVER allowed to match lexical clauses.
 * - Named ops (`Fx.named("AskLLM")`) carry `key === name` so they match host comodels and cross-program
 *   serialized continuations by name.
 */
export class EffectOpObj extends Opaque {
  override readonly tag = "FxOp"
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
    return this.named ? `FxOp.named(${JSON.stringify(this.name)})` : `FxOp(${JSON.stringify(this.name)})`
  }
}

/**
 * Names an `Fx.define` namespace never makes an operation for: its own metadata (`namespace`, `name`, `lexical`),
 * `ops`, `then` (so `await` never takes a namespace for a thenable), the handler clause keys (`return`, `throw`, the
 * wildcard `*`), `Object.prototype`'s members and `toJSON`, which display, conversion and `JSON.stringify` read. The
 * Rust VM's `NAMESPACE_RESERVED` is the same list.
 */
export const NAMESPACE_RESERVED: ReadonlySet<string> = new Set([
  "namespace",
  "name",
  "lexical",
  "ops",
  "then",
  "return",
  "throw",
  "*",
  "constructor",
  "toString",
  "toLocaleString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "__proto__",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
  "toJSON",
])

/**
 * An `Fx.define(namespace, options?)` namespace: a frozen object whose operations are made the first time a program
 * reads them, so no runtime spec is needed. `Nav.pick` is a function performing the op `Nav.pick` (or, for a lexical
 * namespace, the capability `<prefix>.pick`, which only this namespace's handlers match) with its arguments as one
 * tuple. Each made function is kept as a frozen, hidden own property, so a
 * namespace answers the same function every time and an inherited property never stands in for an operation.
 *
 * Like an effect op, a namespace belongs to the whole run: it and what it makes are allocated in the root world, so no
 * multi-shot branch copies them. Its op keys follow from `prefix` and the name read alone, so a namespace restored from
 * bytes makes the very keys the original did.
 */
export class EffectNamespaceObj extends LazyMembers {
  override readonly tag = "FxNamespace"
  constructor(
    proto: Obj,
    readonly namespace: string,
    /** The namespace for a named one; a lexical one's capability, `\0eff-cap:<uuid>`, which is never shown. */
    readonly prefix: string,
    readonly lexical: boolean,
    /** The prelude's `effNamespaceOpCall(op, ...args)`, which each made function calls with its op bound. */
    readonly call: Callable,
    readonly opProto: Obj,
    readonly fnProto: Obj,
  ) {
    super(proto)
  }

  /** Sets the namespace's own metadata and freezes it; called once, as it is made. */
  seal(): this {
    define(this, "namespace", this.namespace, frozen)
    define(this, "name", this.namespace, frozen)
    define(this, "lexical", this.lexical, frozen)
    this.extensible = false
    return this
  }

  override member(key: PropertyKey): Value | undefined {
    if (typeof key !== "string" || NAMESPACE_RESERVED.has(key)) return undefined
    const previous = setActiveWorld(0)
    try {
      const op = new EffectOpObj(this.opProto, `${this.namespace}.${key}`, `${this.prefix}.${key}`, !this.lexical)
      const perform = new BoundFn(this.fnProto, this.call, undefined, [op], key, 0)
      define(perform, "name", key, readonly)
      define(this, key, perform, frozen)
      return perform
    } finally {
      setActiveWorld(previous)
    }
  }

  /** The op `name` performs, made now if it has not been read yet; undefined for a reserved name. */
  op(name: string): EffectOpObj | undefined {
    const slot = this.props.get(name)
    const perform = slot !== undefined && "value" in slot ? slot.value : this.member(name)
    return perform instanceof BoundFn && perform.boundArgs[0] instanceof EffectOpObj ? perform.boundArgs[0] : undefined
  }

  override get describe(): string {
    return `effect namespace ${this.namespace}`
  }

  override inspect(): string {
    return `FxNamespace(${JSON.stringify(this.namespace)})`
  }
}

/** Why a decoded `Fx.define` namespace is not one a runtime could have made, or undefined when it is well-formed. */
const effectNamespaceProblem = (ns: EffectNamespaceObj): string | undefined => {
  if (typeof ns.namespace !== "string" || ns.namespace.length === 0 || typeof ns.lexical !== "boolean") {
    return "effect namespace is malformed."
  }
  if (!(ns.call instanceof Fn) || !(ns.opProto instanceof Obj) || !(ns.fnProto instanceof Obj)) {
    return `effect namespace '${ns.namespace}' is malformed.`
  }
  if (ns.lexical ? !LEXICAL_KEY_PATTERN.test(ns.prefix) : ns.prefix !== ns.namespace) {
    return `effect namespace '${ns.namespace}' is inconsistent.`
  }
  return undefined
}

/**
 * Explicit shared mutable cell (`Fx.shared(initial)`).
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
 * Linear / affine resource lifecycle guard (`Fx.guard`).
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
 * First-class delimited microtask sub-scheduler allocated inside a handler world (`Fx.runDelimited`).
 */
export class DelimitedSchedulerObj extends Opaque {
  override readonly tag = "DelimitedScheduler"
  readonly queue: Array<Job> = []
  // Pending observations are control state, just like the jobs that may handle them.
  readonly unhandled = new Map<PromiseObj, Diagnostic>()
  readonly tasks: Array<Task> = []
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

// Jobs already retain the registration site in their parked frame or result capability. Read it
// before resuming the frame, while its pc still points just beyond the suspending await.
const jobSite = (job: Job): AstNode | undefined => {
  if (job.kind !== "reaction") return undefined
  const r = job.reaction
  switch (r.kind) {
    case "await": {
      const frame = r.frames[r.frames.length - 1]
      if (frame && !(frame.code.flags & CodeFlags.INTERNAL)) return frame.code.siteAt(frame.pc - 1)
      return undefined
    }
    case "handler": return r.derived.site
    case "combinator": return r.combination.made.site
    case "finally": return r.site
    case "settle":
    case "finallyCleaned":
    case "finallyOutcome": return r.target.site
    default: return undefined
  }
}

/** Parsed specification of a guest algebraic effect handler. */
export class HandlerSpec {
  // A shared object or closure can still hold the original handle for a job
  // after its settlement moved into a shot. Resolve such handles in this scope.
  declare aliases?: Map<PromiseObj | Resolving, PromiseObj | Resolving>
  // The keys that name an isolating scope's copy of a handle. The handle itself keeps its own entry, since a
  // variable that scope does not own still holds it. Copies are replaced each time, so the table does not grow.
  declare copiedAliases?: Set<PromiseObj | Resolving>
  declare exposedResolvers?: boolean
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
    public asyncSettling: Resolving | undefined = undefined,
    readonly syncBody: boolean = asyncSettling === undefined,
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
    readonly asyncSettling: Resolving | undefined,
    readonly savedDelimited: DelimitedSchedulerObj | undefined,
  ) {}
}

/**
 * First-class, multi-shot, serializable delimited continuation.
 */
export class ContinuationObj extends Opaque {
  override readonly tag = "Continuation"
  used = 0
  aborted = false
  /**
   * Captured by a perform of a namespace operation (`$PerformTuple`): its argument is the `{ $effTuple, args }`
   * box of the call's arguments. Only the VM sets it, so an SDK handler unpacks a box only from such a perform, never
   * one a program passed to `Fx.perform` itself (Rust's `PERFORMED_TUPLE`).
   */
  performedTuple = false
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
    readonly asyncSettling: Resolving | undefined = undefined,
    readonly work: PendingWork | undefined = undefined,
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

// --- World Ancestry Helpers ---

/** Where a world's parent is looked up: the VM's record, or that and a continuation's own (see `parentLookup`). */
export type WorldParents = Pick<ReadonlyMap<number, number>, "get">

export const isWorldInSubtree = (world: number, rootWorld: number, parents: WorldParents): boolean => {
  if (world === 0 || rootWorld === 0) return false
  let cur: number | undefined = world
  let steps = 0
  while (cur !== undefined && cur !== 0 && steps++ < 4096) {
    if (cur === rootWorld) return true
    cur = parents.get(cur)
  }
  return false
}

/**
 * The `child -> parent` entries of `rootWorld` and every world under it (a continuation's own ancestry record), walked
 * down the VM's child lists: the cost is the subtree's size, not every world the run ever allocated.
 */
const collectWorldSubtreeParents = (vm: Vm, rootWorld: number): Array<readonly [number, number]> => {
  const out: Array<readonly [number, number]> = []
  const parent = vm.worldParents.get(rootWorld)
  if (parent === undefined) return out
  out.push([rootWorld, parent])
  for (let i = 0; i < out.length; i++) {
    const kids = vm.worldChildren.get(out[i]![0])
    if (kids !== undefined) for (const kid of kids) out.push([kid, out[i]![0]])
  }
  return out
}

/** Looks a world's parent up in the VM's record first, then in `extra` (a continuation's own record of its worlds). */
const parentLookup = (vm: Vm, extra: ReadonlyArray<readonly [number, number]> | undefined): WorldParents => {
  if (extra === undefined || extra.length === 0) return vm.worldParents
  let own: Map<number, number> | undefined
  return { get: (w) => vm.worldParents.get(w) ?? (own ??= new Map(extra)).get(w) }
}

// --- Transactional World Graph Cloner (Bijective Subtree Remapping + Exhaustive Subclass Support) ---

/**
 * Where a graph clone takes fresh worlds, promise ids and pending-promise counts from. The live sink allocates straight from the VM; an import stages everything (`StagedCloneSink`) and commits only
 * once the whole continuation is known good.
 */
export type CloneSink = {
  allocateWorld(parent: number): number
  nextPromiseId(): number
  pendingPromises(count: number): void
  /** Registers a cloned Map/Set iterator position with its table, so the table moves it when it compacts. */
  track(table: OrderedTable, cursor: Position): void
}

const liveSink = (vm: Vm, extra?: readonly unknown[]): CloneSink => ({
  allocateWorld: (parent) => vm.allocateWorld(parent),
  nextPromiseId: () => vm.scheduler.nextID++,
  pendingPromises: (count) => vm.scheduler.chargePending(count, extra),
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
  pendingPromises(count: number): void {
    this.pending += count
  }
  /** A cursor on a live table (a host global's Map) is registered only on commit, so a failed import leaves none. */
  track(table: OrderedTable, cursor: Position): void {
    this.cursors.push([table, cursor])
  }
  commit(): void {
    const vm = this.vm
    if (this.pending) vm.scheduler.chargePending(this.pending)
    for (const [id, parent] of this.worlds) vm.recordWorld(id, parent)
    vm.worldCounter += this.worlds.length
    vm.scheduler.nextID += this.promises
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
  /**
   * What encloses the handled computation in the clone. Its jobs run under whoever resumes it, as its frames do, so a
   * capture drops the enclosing scope and a resume supplies its own.
   */
  readonly enclosing?: { readonly env: HandlerEnv | undefined; readonly delimited: DelimitedSchedulerObj | undefined }
  /** First capture of live jobs, where shared guest handles acquire private settlements. */
  readonly capture?: HandlerSpec
  /** Where fresh ids come from; the live VM by default. */
  readonly sink?: CloneSink | undefined
  /**
   * Import mode: the frames were just decoded from another VM's bytes, and `donorParents` is that VM's record of the
   * continuation's worlds. Donor world ids live in their own namespace (a receiver's world with the same number is
   * unrelated), so ancestry is read from `donorParents` only, every decoded object is copied, worlds inside the donor
   * subtree get fresh receiver worlds, and worlds outside it become the importing one: a handler around the import
   * isolates what its shots do to those objects, as it does for anything else made in its body.
   */
  readonly donorParents?: ReadonlyMap<number, number> | undefined
  /**
   * Import mode: the worlds of continuations the imported one refers to but does not own. An `isolate: false` handler
   * shares a `k` its body holds, so that `k` keeps worlds of its own beside the imported subtree. Each gets a fresh
   * world under `parent`: without one, its shots could no longer tell their own control flow from anyone else's.
   */
  readonly detached?: { readonly roots: ReadonlySet<number>; readonly parent: number } | undefined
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
  readonly running: ReadonlyMap<GeneratorObj, Frame>
} => {
  const isolate = options.isolate ?? true
  const extraRoots = options.extraRoots
  // The answer substitutions are live on the host stack until the new marker
  // is installed. A pending-limit recount during cloning must include them.
  const sink = options.sink ?? liveSink(vm, options.substitutions)
  let pendingCopies = 0
  // Whether the graph holds a settlement a shared handle might need routing to.
  let settlements = false
  const donorParents = options.donorParents
  const importing = donorParents !== undefined
  const parents: WorldParents = importing ? donorParents : parentLookup(vm, options.extraParents)
  const detached = options.detached
  const inSubtree = (w: number): boolean => {
    if (w === rootWorld || isWorldInSubtree(w, rootWorld, parents)) return true
    if (detached) for (const root of detached.roots) if (isWorldInSubtree(w, root, parents)) return true
    return false
  }
  // `inControl`: async control flow (promises, resolving functions, delimited schedulers) made in the subtree, copied
  // per shot even under `isolate: false`. `inWorld`: the program's own objects, copied only when isolating.
  const inControl = (w: number): boolean => (importing ? true : isWorldInSubtree(w, rootWorld, parents))
  const inWorld = (w: number): boolean => (importing ? true : isolate && isWorldInSubtree(w, rootWorld, parents))
  const worldMap = new Map<number, number>([[rootWorld, newRootWorld]])
  // Map/Set positions to register once the whole graph is cloned (their tables may still be filling in).
  const cursors: Array<readonly [MapObj | SetObj, Position]> = []
  // Generators the shots share whose body the clone holds running (see `running` in the result).
  const runningShared = new Map<GeneratorObj, Frame>()
  // The working state of the native loops the cloned frames are paused in (see `eachLoopState`).
  const loopState = new Set<Obj>()

  // Lazily allocates a fresh mirrored world preserving parent-child ancestry inside `rootWorld`'s subtree. Worlds are
  // remapped whether or not objects are isolated: handler targets, guards and a shot's new objects live in its worlds.
  const remapWorld = (oldWorld: number): number => {
    if (importing ? !inSubtree(oldWorld) : !inControl(oldWorld)) return importing ? vm.activeWorld : oldWorld
    const mapped = worldMap.get(oldWorld)
    if (mapped !== undefined) return mapped
    const oldParent = parents.get(oldWorld) ?? 0
    const newParent =
      oldParent !== 0 && inSubtree(oldParent) ? remapWorld(oldParent)
      : detached?.roots.has(oldWorld) ? detached.parent
      : newRootWorld
    const fresh = sink.allocateWorld(newParent)
    worldMap.set(oldWorld, fresh)
    return fresh
  }

  const memo = new Map<unknown, unknown>(options.substitutions)
  // Filling in a copy (an object's properties, an array's items, a cell's value, a collection's entries) recurses into
  // what it holds. Past `CLONE_NESTING` nested fills the fill is queued instead, to run once the current one unwinds:
  // a long chain (a linked list thousands deep) clones in bounded stack, as the serializer walks it. Each copy is in the
  // memo before it is filled, so every reference still reaches the one copy, and the queue is drained before anything
  // reads the clone.
  let nesting = 0
  const queued: Array<() => void> = []
  const fill = (task: () => void): void => {
    if (nesting >= CLONE_NESTING) {
      queued.push(task)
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
      fill(next)
    }
  }
  const prevWorld = setActiveWorld(newRootWorld)
  try {
    const cloneValue = <T>(val: T): T => {
      if (val === null || val === undefined || typeof val !== "object") return val
      const existing = memo.get(val)
      if (existing !== undefined) return existing as T

      if (val instanceof Frame) return cloneFrame(val) as unknown as T
      if (val instanceof Obj) {
        // Never clone intrinsics, shared cells, effect ops and namespaces, natives, or host namespaces.
        if (
          val.intrinsic !== 0 ||
          val instanceof SharedCellObj ||
          val instanceof EffectOpObj ||
          val instanceof EffectNamespaceObj ||
          val instanceof Native ||
          val instanceof HostNamespace
        ) {
          return val
        }
        // A generator is the program's object, shared like any other, so every reference to it (a local, a property)
        // is still the one generator in each shot. What is a shot's own about it are the requests pending when it was
        // captured: a running body's frame and a pending `return`'s reaction carry copies of them (`clonePending`).
        // The implicit for-await adapter owns a cursor. Each shot advances its own copy even
        // when the underlying iterable and the mapper's other guest objects stay shared.
        const control =
          val instanceof PromiseObj || val instanceof Resolver ||
          val instanceof DelimitedSchedulerObj || val instanceof AsyncFromSyncIterator
        // A native loop's own working state is the shot's own too, like its frame (see `eachLoopState`).
        const own = control || loopState.has(val)
        if (!(own ? inControl(val.world) : inWorld(val.world))) return val
        return cloneObj(val) as unknown as T
      }
      // $vmCombine holds the record before there is even a first reaction.
      if (val instanceof Combination) return cloneCombination(val) as T
      if (val instanceof ClassInfo) {
        const copy = new ClassInfo(val.derived)
        memo.set(val, copy)
        fill(() => Object.assign(copy, { fields: cloneValue(val.fields), errorBase: cloneValue(val.errorBase) }))
        return copy as T
      }
      if (val instanceof VmInternalFn) {
        const copy = new VmInternalFn(val.code)
        memo.set(val, copy)
        fill(() => Object.assign(copy, { boundArgs: cloneValue(val.boundArgs) }))
        return copy as T
      }
      if (val instanceof Invoke) {
        const copy = new Invoke(val.callable, val.thisValue, [], val.site)
        memo.set(val, copy)
        fill(() => Object.assign(copy, {
          callable: cloneValue(val.callable), thisValue: cloneValue(val.thisValue), args: cloneValue(val.args),
        }))
        return copy as T
      }
      if (val instanceof HostFailure) {
        const copy = new HostFailure(val.kind, val.message, val.suggestions)
        memo.set(val, copy)
        Object.assign(copy, { node: val.node, trace: val.trace })
        return copy as T
      }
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
        fill(() => Object.assign(copy, { iterator: cloneValue(val.iterator), next: cloneValue(val.next) }))
        return copy as unknown as T
      }
      // Every copy below is in the memo before anything it holds is cloned (a cycle reaches the one copy), and what it
      // holds is cloned in a `fill`, so a long chain (nested handler environments, delimited schedulers) clones in
      // bounded stack.
      // Rejections travel through frames and queued jobs as wrappers. A PendingThrow
      // can already have materialized an ErrorObj which points back to that same failure.
      if (val instanceof Throw || val instanceof PendingThrow) {
        const copy = val instanceof Throw
          ? new Throw(val.value)
          : new PendingThrow(val.type, val.message, val.node, val.kind, val.suggestions)
        memo.set(val, copy)
        fill(() => Object.assign(copy, { node: val.node, trace: val.trace, value: cloneValue(val.value) }))
        return copy as unknown as T
      }
      if (val instanceof ContinuationAbort) {
        const copy = new ContinuationAbort(val.reason, val.pc)
        memo.set(val, copy)
        fill(() => Object.assign(copy, {
          reason: cloneValue(val.reason), start: val.start, done: cloneValue(val.done), generator: cloneValue(val.generator),
        }))
        return copy as unknown as T
      }
      if (val instanceof AbortBarrierTarget) {
        const copy = new AbortBarrierTarget(
          remapWorld(val.parentWorldId), remapWorld(val.worldId), val.steps, val.reason, val.asyncRoot,
        )
        memo.set(val, copy)
        fill(() => Object.assign(copy, {
          steps: cloneValue(val.steps), reason: cloneValue(val.reason), done: cloneValue(val.done),
          spec: cloneValue(val.spec),
        }))
        return copy as unknown as T
      }
      if (val instanceof FinallyTarget) {
        const copy = new FinallyTarget(vm.scheduler, val.made, val.site, val.outcome)
        memo.set(val, copy)
        fill(() => Object.assign(copy, { made: cloneValue(val.made), outcome: cloneCompletion(val.outcome) }))
        return copy as unknown as T
      }
      if (val instanceof AsyncFromSyncCloseTarget) {
        const copy = new AsyncFromSyncCloseTarget(val.made, val.reason)
        memo.set(val, copy)
        fill(() => Object.assign(copy, { made: cloneValue(val.made), reason: cloneValue(val.reason) }))
        return copy as unknown as T
      }
      if (val instanceof Convert || val instanceof Prefetch) {
        const copy = val instanceof Convert
          ? new Convert(val.hints, val.values, val.ordinal, val.coerce)
          : new Prefetch(val.reads)
        memo.set(val, copy)
        fill(() => Object.assign(copy, val instanceof Convert
          ? { values: cloneValue(val.values) }
          : { reads: cloneValue(val.reads) }))
        return copy as unknown as T
      }
      if (val instanceof PendingWork) {
        const copy = new PendingWork()
        memo.set(val, copy)
        fill(() => {
          for (const [owner, job] of val.ready) copy.ready.push([cloneValue(owner), cloneJob(job)])
          for (const [source, r] of val.waiting) {
            const host = r.kind === "settle" && r.host !== undefined
            copy.waiting.push([host && !importing ? source : cloneValue(source), cloneReaction(r)])
          }
          for (const [frame, entry] of val.parked) {
            const tag = importing ? vm.activeTag : entry.tag
            copy.parked.push([cloneValue(frame), {
              promise: cloneValue(entry.promise), result: cloneValue(entry.result), node: entry.node,
              ...(tag !== undefined ? { tag } : {}),
            }])
          }
          for (const [owner, task] of val.tasks) {
            copy.tasks.push([cloneValue(owner), { ...task, world: remapWorld(task.world), run: cloneValue(task.run) }])
          }
        })
        return copy as T
      }
      if (val instanceof HandlerTarget) {
        if (!inControl(val.worldId)) return val
        const copy = new HandlerTarget(
          val.spec,
          remapWorld(val.worldId),
          remapWorld(val.parentWorldId),
          val.savedDelimited,
          val.asyncSettling,
          val.syncBody,
          val.fromAsyncWake,
          val.chained,
        )
        memo.set(val, copy)
        fill(() =>
          Object.assign(copy, {
            spec: cloneValue(val.spec),
            savedDelimited: cloneValue(val.savedDelimited),
            asyncSettling: cloneValue(val.asyncSettling),
          }),
        )
        return copy as unknown as T
      }
      if (val instanceof HandlerEnv) {
        // Jobs parked on either side of an inner perform must still point
        // at one outer handler, including the bindings it acquires later.
        if (!inControl(val.worldId)) return val
        const copy = new HandlerEnv(val.spec, remapWorld(val.worldId), val.parent, val.asyncSettling, val.savedDelimited)
        memo.set(val, copy)
        const enclosing = val.worldId === rootWorld ? options.enclosing : undefined
        fill(() =>
          Object.assign(copy, {
            spec: cloneValue(val.spec),
            parent: enclosing ? enclosing.env : cloneValue(val.parent),
            asyncSettling: cloneValue(val.asyncSettling),
            savedDelimited: enclosing ? enclosing.delimited : cloneValue(val.savedDelimited),
          }),
        )
        return copy as unknown as T
      }
      if (val instanceof HandlerSpec) {
        if (val === options.capture && !val.aliases) {
          // The clauses were made outside the handler, so every shot has the same ones. The template
          // only needs a spec of its own to hold its bindings.
          const copy = new HandlerSpec(
            val.clauses, val.wildcardClause, val.returnClause, val.throwClause, val.shallow, val.isolate, val.oneShot,
          )
          if (val.exposedResolvers) copy.exposedResolvers = true
          memo.set(val, copy)
          return copy as unknown as T
        }
        const clauses = new Map<string, Callable>()
        const copy = new HandlerSpec(clauses, undefined, undefined, undefined, val.shallow, val.isolate, val.oneShot)
        memo.set(val, copy)
        fill(() => {
          if (val.exposedResolvers) copy.exposedResolvers = true
          for (const [k, c] of val.clauses) clauses.set(k, cloneValue(c))
          if (val.aliases) {
            copy.aliases = new Map()
            for (const [key, target] of val.aliases) {
              const own = isolate ? cloneValue(key) : key
              const settlement = cloneValue(target)
              const copied = val.copiedAliases?.has(key)
              // An import copies every holder, so nothing can still have the decoded handle.
              if (own !== key && !copied && !importing) copy.aliases.set(key, settlement)
              copy.aliases.set(own, settlement)
              if (copied || (own !== key && !importing)) (copy.copiedAliases ??= new Set()).add(own)
            }
          }
          ;(copy as { wildcardClause: Callable | undefined }).wildcardClause = cloneValue(val.wildcardClause)
          ;(copy as { returnClause: Callable | undefined }).returnClause = cloneValue(val.returnClause)
          ;(copy as { throwClause: Callable | undefined }).throwClause = cloneValue(val.throwClause)
        })
        return copy as unknown as T
      }
      if (val instanceof Resolving) {
        if (!inControl(val.promise.world)) return val
        settlements = true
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
      // These are immutable descriptors or stateless sentinels. All mutable
      // records must have an explicit copy path, including frame-only values.
      if (val instanceof VmIntrinsic || val instanceof Code || val instanceof Interruption ||
          val instanceof HostNamespace || val instanceof Lost || val instanceof UnloadedCell) return val
      throw typeError(`Cannot clone unsupported internal record '${val.constructor?.name}' across transactional branches.`)
    }

    const copyObjProps = (src: Obj, dst: Obj): void => fill(() => fillObjProps(src, dst))

    // A view's buffer, cloned with its fills queued: the view's copy goes into the memo before anything the buffer holds
    // is cloned, so a property of the buffer that refers back to the view (`view.buffer.owner = view`) reaches it.
    const cloneBuffer = (buffer: ArrayBufferObj): ArrayBufferObj => {
      const outer = nesting
      nesting = CLONE_NESTING
      try {
        return cloneValue(buffer)
      } finally {
        nesting = outer
      }
    }

    const fillObjProps = (src: Obj, dst: Obj): void => {
      dst.extensible = src.extensible
      dst.hasProgramAccessors = src.hasProgramAccessors
      dst.proto = src.proto === null ? null : cloneValue(src.proto)
      dst.world = remapWorld(src.world)
      for (const [k, slot] of src.props) {
        if (slot instanceof StackSlot) {
          const s = new StackSlot(dst as ErrorObj, slot.trace ?? "")
          if (slot.trace === undefined) s.value = cloneValue(slot.value)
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
        chargeObject()
        const copy = Object.create(Fn.prototype) as Fn
        memo.set(obj, copy)
        ;(copy as unknown as { props: Map<string | symbol, Slot> }).props = new Map()
        ;(copy as { intrinsic: number }).intrinsic = 0
        ;(copy as { code: Code }).code = obj.code
        ;(copy as { length: number }).length = obj.length
        // A captured cell can reach a parked frame of this very closure through a promise reaction.
        // Publish the array first so that frame.cells aliases it even while the copy is being filled.
        const cells = new Array<Cell>(obj.cells.length)
        ;(copy as { cells: ReadonlyArray<Cell> }).cells = cells.length === 0 ? EMPTY_CELLS : cells
        for (let i = 0; i < cells.length; i++) cells[i] = cloneValue(obj.cells[i]!)
        copy.home = obj.home === undefined ? undefined : cloneValue(obj.home)
        copy.klass = cloneValue(obj.klass)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof BoundFn) {
        chargeObject()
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
        // PendingWork carries the registrations of this computation. Observers registered
        // outside it (possibly in another session cell) stay on the source promise.
        if (copy.state === "pending") {
          pendingCopies++
          settlements = true
        }
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof GeneratorObj) {
        const copy = new GeneratorObj(baseProto, obj.asynchronous)
        memo.set(obj, copy)
        copy.state = obj.state
        fill(() => {
          copy.frame = obj.frame === undefined ? undefined : cloneValue(obj.frame)
          for (const item of obj.queue) copy.queue.push(cloneEntry(item))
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
      if (obj instanceof TypedArrayObj) {
        // Views share the memoized buffer, even when that buffer lives outside this shot. A bufferless
        // view owns its entire allocation. Copy the raw bits, including floating-point NaN payloads.
        const buffer = obj.buffer === undefined ? undefined : cloneBuffer(obj.buffer)
        const storage = buffer?.data ?? obj.memory.slice(0)
        const { byteOffset, length } = obj.array
        const copy =
          obj instanceof BufferObj
            ? new BufferObj(baseProto, new Uint8Array(storage, byteOffset, length), buffer)
            : obj instanceof Bytes
              ? new Bytes(baseProto, new Uint8Array(storage, byteOffset, length), buffer)
              : new TypedArrayObj(baseProto, new (hostKind(obj.tag))(storage, byteOffset, length), buffer)
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof DataViewObj) {
        // A view clones with its buffer (through the memo, so every view and array over one buffer in a branch shares
        // that branch's copy): a write through it in one branch never reaches another.
        const clonedBuf = cloneBuffer(obj.buffer)
        const copy = new DataViewObj(
          baseProto,
          new DataView(clonedBuf.data, obj.view.byteOffset, obj.view.byteLength),
          clonedBuf,
        )
        memo.set(obj, copy)
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof ErrorObj) {
        const copy = new ErrorObj(baseProto)
        memo.set(obj, copy)
        if (obj.failure !== undefined) fill(() => { copy.failure = cloneValue(obj.failure) })
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof IteratorObj) {
        const copy = new IteratorObj(baseProto, obj.cursor)
        memo.set(obj, copy)
        fill(() => Object.assign(copy, { cursor: cloneCursor(obj.cursor) }))
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof AsyncFromSyncIterator) {
        // The adapter and its close-on-rejection reaction must share one cursor.
        const copy = new AsyncFromSyncIterator(baseProto, obj.sync, obj.site)
        memo.set(obj, copy)
        fill(() => Object.assign(copy, { sync: cloneCursor(obj.sync) }))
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
        const copy = new Resolver(baseProto, "", obj.resolving, obj.kind)
        memo.set(obj, copy)
        fill(() => Object.assign(copy, { resolving: cloneValue(obj.resolving) }))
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
        chargeObject()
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
        const copy = new DelimitedSchedulerObj(baseProto, obj.prevDelimited)
        copy.active = obj.active
        memo.set(obj, copy)
        fill(() => {
          Object.assign(copy, { prevDelimited: cloneValue(obj.prevDelimited) })
          for (const [promise, warning] of obj.unhandled) copy.unhandled.set(cloneValue(promise), warning)
          for (const job of obj.queue) copy.queue.push(cloneJob(job))
          for (const task of obj.tasks) copy.tasks.push({ label: task.label, run: cloneValue(task.run), world: remapWorld(task.world) })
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
          obj.onFork,
          obj.onSuspend,
          obj.onAbort,
        )
        copy.released = obj.released
        memo.set(obj, copy)
        fill(() =>
          Object.assign(copy, {
            onFork: cloneValue(obj.onFork),
            onSuspend: cloneValue(obj.onSuspend),
            onAbort: cloneValue(obj.onAbort),
          }),
        )
        copyObjProps(obj, copy)
        return copy
      }
      if (obj instanceof ContinuationObj) {
        const copy = new ContinuationObj(
          baseProto,
          [],
          obj.markerCode,
          obj.markerPc,
          obj.markerSp,
          obj.spec,
          remapWorld(obj.worldId),
          obj.worldParents.map(([c, p]) => [remapWorld(c), remapWorld(p)] as const),
          obj.opName,
          obj.savedDelimited,
          obj.asyncSettling,
          obj.work,
          [],
          obj.shotState,
          obj.asyncChained,
          obj.guards.map((_, i) => remapWorld(guardOwnerOf(obj, i))),
        )
        copy.used = obj.used
        copy.aborted = obj.aborted
        copy.performedTuple = obj.performedTuple
        memo.set(obj, copy)
        fill(() => {
          for (const f of obj.frames) copy.frames.push(cloneValue(f))
          for (const g of obj.guards) copy.guards.push(cloneValue(g))
          Object.assign(copy, {
            spec: cloneValue(obj.spec),
            savedDelimited: cloneValue(obj.savedDelimited),
            asyncSettling: cloneValue(obj.asyncSettling),
            work: cloneValue(obj.work),
          })
        })
        copyObjProps(obj, copy)
        return copy
      }
      // Exhaustive safety: refuse to silently drop internal state of an unsupported exotic Obj subclass!
      throw typeError(`Cannot clone unsupported host/builtin object of type '${obj.constructor.name}' across transactional branches.`)
    }

    const cloneCompletion = (c: Completion): Completion =>
      c.ok ? { ok: true, value: cloneValue(c.value) } : { ok: false, error: cloneValue(c.error) }

    const cloneCombination = (c: Combination): Combination => {
      const existing = memo.get(c)
      if (existing !== undefined) return existing as Combination
      const copy = new Combination(c.name, c.made)
      copy.remaining = c.remaining
      memo.set(c, copy)
      fill(() => {
        Object.assign(copy, { made: cloneValue(c.made) })
        for (const v of c.values) copy.values.push(cloneValue(v))
        for (const r of c.reasons) copy.reasons.push(cloneValue(r))
      })
      return copy
    }

    // Cell ids are local to a session. An imported, untagged job joins the receiving cell. Numeric
    // ids in a donor must never happen to select a same-numbered cell in this VM.
    const tagOf = (work: Job | Reaction): number | undefined => {
      if (importing) {
        if (work.tag !== undefined) throw new SnapshotError("A portable continuation cannot carry a session cell tag.")
        return vm.activeTag
      }
      if (work.tag !== undefined && work.tag !== vm.activeTag) {
        throw typeError("A continuation cannot take over pending work from another session cell.")
      }
      return work.tag
    }

    // A reaction's copy starts out holding the original's parts, goes in the memo, and is filled in afterwards (see
    // `fill`), so a promise chain that reaches the reaction again (through its derived promise, say) finds this copy.
    const cloneReaction = (r: Reaction): Reaction => {
      const existing = memo.get(r)
      if (existing !== undefined) return existing as Reaction
      const copy = { ...r } as Reaction & Record<string, unknown>
      const tag = tagOf(r)
      if (tag !== undefined) copy.tag = tag
      if (r.world !== undefined) copy.world = remapWorld(r.world)
      memo.set(r, copy)
      fill(() => {
        switch (r.kind) {
          case "await": {
            const frames = r.frames.map((f) => cloneValue(f))
            Object.assign(copy, { frames })
            if (r.handlerEnv !== undefined) Object.assign(copy, { handlerEnv: cloneValue(r.handlerEnv) })
            break
          }
          case "settle":
          case "finallyCleaned":
            Object.assign(copy, { target: cloneValue(r.target) })
            break
          case "handler":
            Object.assign(copy, {
              onFulfilled: cloneValue(r.onFulfilled),
              onRejected: cloneValue(r.onRejected),
              derived: cloneValue(r.derived),
            })
            if (r.handlerEnv !== undefined) Object.assign(copy, { handlerEnv: cloneValue(r.handlerEnv) })
            break
          case "combinator":
            Object.assign(copy, { combination: cloneCombination(r.combination) })
            break
          case "finally":
            Object.assign(copy, { cleanup: cloneValue(r.cleanup), target: cloneValue(r.target) })
            if (r.handlerEnv !== undefined) Object.assign(copy, { handlerEnv: cloneValue(r.handlerEnv) })
            break
          case "finallyOutcome":
            Object.assign(copy, {
              target: cloneValue(r.target),
              outcome: cloneCompletion(r.outcome),
            })
            break
          case "awaitReturn":
            Object.assign(copy, {
              generator: cloneValue(r.generator),
              pending: clonePending(r.generator, r.pending, true) ?? [],
            })
            break
          case "asyncFromSync":
            Object.assign(copy, {
              made: cloneValue(r.made),
              close: r.close === undefined ? undefined : cloneCursor(r.close),
            })
            break
        }
        if (r.owner !== undefined) copy.owner = cloneValue(r.owner)
      })
      return copy
    }

    // An async generator's queue entry, reached from the generator's queue or a run's own requests (`Frame.pending`,
    // an `awaitReturn` reaction). Every copy is one per entry (through the memo, so a copied generator's queue and its
    // runs reach the same one), with the shot's own payload: its request value and resolving functions are remapped
    // into the shot. The `id` is kept, so on a generator the shots share a run's copy still names the request queued
    // there (see `completeStep`).
    const cloneEntry = (entry: GeneratorEntry): GeneratorEntry => {
      const existing = memo.get(entry)
      if (existing !== undefined) return existing as GeneratorEntry
      const copy = { id: entry.id, request: entry.request, resolving: entry.resolving }
      memo.set(entry, copy)
      fill(() => {
        copy.request = cloneRequest(entry.request)
        copy.resolving = cloneValue(entry.resolving)
      })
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
      // A sibling may already have advanced to a new request. Only the
      // run servicing the queue head can take the requests behind it.
      if (inFlight && options.capture && cloneValue(generator) === generator &&
          (!own.length || own[0]!.id === generator.queue[0]?.id)) {
        const mine = new Set(own.map((entry) => entry.id))
        for (const entry of generator.queue) if (!mine.has(entry.id)) own.push(entry)
      }
      if (pending === undefined && own.length === 0) return undefined
      return own.map((entry) => cloneEntry(entry))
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
      const copy: CustomIterator = { iterator: cursor.iterator, next: cursor.next, asynchronous: cursor.asynchronous }
      memo.set(cursor, copy)
      fill(() => Object.assign(copy, { iterator: cloneValue(cursor.iterator), next: cloneValue(cursor.next) }))
      return copy
    }

    const cloneJob = (job: Job): Job => {
      const tag = tagOf(job)
      const owner = {
        ...(tag === undefined ? {} : { tag }),
        ...(job.world === undefined ? {} : { world: remapWorld(job.world) }),
      }
      switch (job.kind) {
        case "cell":
          throw new SnapshotError("A session root cannot belong to a delimited queue.")
        case "reaction":
          return {
            ...owner,
            kind: "reaction",
            reaction: cloneReaction(job.reaction),
            settled: cloneCompletion(job.settled),
          }
        case "thenable":
          return {
            ...owner,
            kind: job.kind,
            promise: cloneValue(job.promise),
            thenable: cloneValue(job.thenable),
            then: cloneValue(job.then),
            site: job.site,
            ...(job.handlerEnv !== undefined ? { handlerEnv: cloneValue(job.handlerEnv) } : {}),
          }
        case "thenable-get":
          return {
            ...owner,
            kind: job.kind,
            promise: cloneValue(job.promise),
            thenable: cloneValue(job.thenable),
            ...(job.handlerEnv !== undefined ? { handlerEnv: cloneValue(job.handlerEnv) } : {}),
          }
      }
    }

    // A later perform already routes the original handles. Avoid keeping a
    // chain of private settlements from every intervening shot.
    const privateCopies = options.capture && new Set(options.capture.aliases?.values())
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
      for (const state of eachLoopState(frame)) loopState.add(state)
      const shared = !isolate && !(frame.code.flags & CodeFlags.INTERNAL)
      const register = <T>(value: T): T => {
        const copy = cloneValue(value)
        return shared && (value instanceof PromiseObj || value instanceof Resolver) ? value : copy
      }
      for (let i = 0; i < frame.sp; i++) regs[i] = register(frame.regs[i])
      copy.thisValue = register(frame.thisValue)
      copy.args = frame.args === undefined ? undefined : frame.args.map(register)
      copy.mode = frame.mode
      copy.target = cloneValue(frame.target)
      // Until an async call first awaits or returns, its answer is private.
      // The caller will receive this shot's promise then. Only a subsequent
      // perform can find it in a guest register, shared object or closure.
      if (frame.answer instanceof PromiseObj) privateCopies?.add(frame.answer)
      // A nested handle or resume also hands out this shot's promise when
      // its marker returns. A marker restored for a wake already handed it out.
      if (frame.target instanceof HandlerTarget && !frame.target.fromAsyncWake && frame.target.asyncSettling) {
        privateCopies?.add(frame.target.asyncSettling.promise)
      }
      copy.answer = cloneValue(frame.answer)
      copy.origin = frame.origin
      copy.counted = frame.counted
      // A running generator body (not one suspended in its generator). An async one answers requests: see
      // `clonePending`. One whose generator the shots share is the generator's body again when the shot runs.
      const generator = frame.mode === Mode.GENERATOR ? frame.target : undefined
      if (generator instanceof GeneratorObj) {
        const running = generator.frame !== frame
        if (generator.asynchronous) copy.pending = clonePending(generator, frame.pending, running)
        if (running && copy.target === generator) runningShared.set(generator, copy)
      }
      return copy
    }

    // Every loop's working state is known before any frame is cloned: a frame below the loop's may hold the same object
    // (a constructor's caller holds the collection a prelude loop fills), and must reach the loop's copy.
    for (const frame of frames) for (const state of eachLoopState(frame)) loopState.add(state)
    const clonedFrames = frames.map((f) => cloneValue(f))
    const clonedExtra = extraRoots === undefined ? [] : extraRoots.map((x) => cloneValue(x))
    drainQueued()
    if (options.capture?.exposedResolvers) {
      // A pending promise can have no job or observer yet. Its only resolver may be
      // inside a shared box which the ordinary copy deliberately leaves untouched.
      // Follow guest references without running getters or following outside observers.
      walkGraph([frames, extraRoots, vm.globalCell, ...vm.ctx.intrinsics.changed()], {
        specs: continuationOnlySpecs(),
        enter(item) {
          if (item instanceof Code || item instanceof Resolving || item instanceof PromiseObj) return false
          if (item instanceof Resolver && !item.resolving.done) cloneValue(item.resolving)
          return !(item instanceof Obj && item.intrinsic > 0)
        },
      })
      drainQueued()
    }
    if (options.capture && privateCopies) {
      const spec = memo.get(options.capture) as HandlerSpec
      // An outer shot may already route a shared handle to control owned
      // by this inner handler. Move the binding with that control, even
      // when the only reference to a resolver lives in a shared object.
      for (let i = vm.frames.length - 1; i >= 0; i--) {
        const frame = vm.frames[i]!
        if (frame.mode !== Mode.HANDLE && frame.mode !== Mode.ABORT_BARRIER) continue
        const inherited = (frame.target as HandlerTarget | AbortBarrierTarget).spec?.aliases
        if (!inherited) continue
        for (const [handle, current] of inherited) {
          const promise = current instanceof PromiseObj ? current : current.promise
          if (inControl(promise.world) && !spec.aliases?.has(handle)) {
            ;(spec.aliases ??= new Map()).set(handle, cloneValue(current))
          }
        }
      }
      drainQueued()
      if (settlements) for (const [source, target] of memo) {
        // Isolated guest registers already hold the copies. A shared box can
        // still hold a handle for a settling job. Index only its capability,
        // never every unresolved promise in the isolated object graph.
        if (source instanceof Resolving) {
          if (source.promise.state !== "pending" || !inControl(source.promise.world)) continue
          const aliases = spec.aliases ??= new Map()
          // An executor can expose its resolver before the call hands back its promise.
          if (!privateCopies.has(source)) aliases.set(source, target as Resolving)
          if (!privateCopies.has(source.promise)) aliases.set(source.promise, (target as Resolving).promise)
        } else if (!isolate && source instanceof PromiseObj && source.state === "pending" &&
            !privateCopies.has(source) && inControl(source.world)) {
          // The memo also contains substitutions for the caller's answer. That
          // outside promise and its observers must never enter the template.
          ;(spec.aliases ??= new Map()).set(source, target as PromiseObj)
        }
      }
    }
    if (pendingCopies) sink.pendingPromises(pendingCopies)
    for (const [source, cursor] of cursors) sink.track(source instanceof MapObj ? source.map : source.set, cursor)
    return { frames: clonedFrames, extra: clonedExtra, worldMap, remap: remapWorld, running: runningShared }
  } finally {
    setActiveWorld(prevWorld)
  }
}

// --- Active Handler Stack / Async Scope Helpers ---

/** Collects the active `Mode.HANDLE` frames below `endExclusive` as an immutable `HandlerEnv` chain. */
export const captureHandlerEnv = (
  vm: Vm,
  endExclusive: number,
): HandlerEnv | undefined => {
  if (vm.handlerDepth === 0) return undefined
  let env: HandlerEnv | undefined = undefined
  for (let i = 0; i < endExclusive; i++) {
    const f = vm.frames[i]!
    if (f.mode === Mode.HANDLE) {
      const t = f.target as HandlerTarget
      // A sync body can start several jobs before returning a promise or a plain value.
      // They all need the same answer. A purely synchronous handler needs no allocation.
      t.asyncSettling ??= inAllocationWorld(t.parentWorldId, () => capability(vm.ctx, f.origin))
      env = new HandlerEnv(t.spec, t.worldId, env, t.asyncSettling, t.savedDelimited)
    }
  }
  return env
}

const isHandlerActiveOnStack = (vm: Vm, world: number): boolean => {
  if (vm.handlerDepth === 0) return false
  for (let i = 0; i < vm.frames.length; i++) {
    const f = vm.frames[i]!
    if (f.mode === Mode.HANDLE && (f.target as HandlerTarget).worldId === world) return true
  }
  return false
}

/** Restore handlers for a job. The callback settles its derived promise. Only an operation
 * clause answers the whole computation, exactly as for a woken await. */
export const restoreHandlerEnv = (vm: Vm, env: HandlerEnv, cleanup = false): void => {
  const chain: Array<HandlerEnv> = []
  for (let cur: HandlerEnv | undefined = env; cur !== undefined; cur = cur.parent) chain.push(cur)
  const markerCode = internalCode("$vmHandleMarker")
  const markerReturnPc = findMarkerReturnPc(markerCode)
  for (let i = chain.length - 1; i >= 0; i--) {
    const item = chain[i]!
    if (isHandlerActiveOnStack(vm, item.worldId)) continue
    const spec = item.spec
    const target = new HandlerTarget(
      cleanup ? Object.assign(
        new HandlerSpec(spec.clauses, spec.wildcardClause, undefined, undefined, spec.shallow, spec.isolate, spec.oneShot),
        { aliases: spec.aliases, exposedResolvers: spec.exposedResolvers },
      ) : spec,
      item.worldId,
      vm.activeWorld,
      cleanup ? vm.scheduler.activeDelimited : item.savedDelimited,
      item.asyncSettling,
      cleanup,
      !cleanup,
    )
    const f = vm.pushInternal(markerCode, [undefined], undefined, Mode.HANDLE, target)
    f.pc = markerReturnPc - (cleanup ? 1 : 0)
    f.sp = markerCode.locals
    if (!cleanup) f.regs[f.sp++] = undefined
    vm.setWorld(item.worldId)
  }
}

// The pc of `$vmHandleMarker`'s `RETURN`, found once: a marker reinstalled on a wake, or a continuation's barrier, is
// parked there with its result on the stack.
let markerReturn: { readonly code: Code; readonly pc: number } | undefined
const findMarkerReturnPc = (code: Code): number => {
  if (markerReturn?.code === code) return markerReturn.pc
  const words = code.code
  let pc = words.length - 1
  for (let i = 0; i < words.length; i++) {
    if ((words[i]! & 0xff) === Op.RETURN) {
      pc = i
      break
    }
  }
  markerReturn = { code, pc }
  return pc
}

// --- Parsing Handler Specifications ---

const parseHandlerSpec = (handlersVal: Value, optionsVal: Value): HandlerSpec => {
  if (!(handlersVal instanceof Obj)) {
    throw typeError("Fx.handle expects a handler object or Map as its second argument.")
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
        throw typeError("Effect handler Map keys must be FxOp values or strings.")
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
  throw typeError("Fx.perform expects an FxOp or operation name string.")
}

// --- Core VM Operations ---

const isAsyncFn = (v: Value): boolean =>
  v instanceof Fn && (v.code.flags & CodeFlags.ASYNC) !== 0 && (v.code.flags & CodeFlags.GENERATOR) === 0

/** Handles `Push` kinds for `Fx.*` built-ins from `Vm.settleNativeResult`. */
export const handleEffectPush = (
  vm: Vm,
  callerFrame: Frame,
  kindName: string,
  slots: Array<unknown>,
  site: AstNode | undefined,
): number | undefined => {
  switch (kindName) {
    case "Fx.op": {
      const name = slots[0] as string
      const named = slots[1] as boolean
      if (name.startsWith(LEXICAL_KEY_PREFIX)) {
        throw typeError("Effect operation names cannot start with the reserved lexical capability prefix.", site)
      }
      const key = named ? name : `${LEXICAL_KEY_PREFIX}${crypto.randomUUID()}`
      callerFrame.regs[callerFrame.sp++] = new EffectOpObj(vm.ctx.builtins.EffectOp, name, key, named)
      return 0
    }
    case "Fx.handle": {
      const bodyFn = slots[0] as Value
      const handlersVal = slots[1] as Value
      const optionsVal = slots[2] as Value
      if (!(bodyFn instanceof Callable)) {
        throw typeError("Fx.handle expects a function as its first argument.", site)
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
    case "Fx.perform": {
      const opVal = slots[0] as Value
      const arg = slots[1] as Value
      const isTuple = Boolean(slots[2])
      return execPerform(vm, callerFrame, opVal, arg, isTuple, site, slots[3] as { readonly arg: unknown } | undefined)
    }
    case "Fx.resume": {
      const k = slots[0] as ContinuationObj
      const val = slots[1] as Value
      const shallowOverride = slots[2] as boolean
      const skipHooks = Boolean(slots[3])
      const asThrow = Boolean(slots[4])
      return execResumeContinuation(vm, callerFrame, k, val, shallowOverride, asThrow, skipHooks, site)
    }
    case "Fx.throw": {
      const k = slots[0] as ContinuationObj
      const errVal = slots[1] as Value
      return execResumeContinuation(vm, callerFrame, k, errVal, false, true, false, site)
    }
    case "Fx.abort": {
      const k = slots[0] as ContinuationObj
      const reason = slots[1] as Value
      return execAbortContinuation(vm, callerFrame, k, reason, site)
    }
    case "Fx.abortNext":
      return abortNext(vm, callerFrame)
    case "Fx.guard": {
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
        if (!(v instanceof Callable)) throw typeError(`Fx.guard '${key}' hook must be a function.`, site)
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
    case "Fx.clone": {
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
        extraRoots: [k.savedDelimited, k.guards, k.asyncSettling, k.work, k.spec],
      })
      const owners = k.guards.map((g, i) => cloned.remap(guardOwnerOf(k, i)))
      const cont = new ContinuationObj(
        vm.ctx.builtins.Continuation,
        cloned.frames,
        k.markerCode,
        k.markerPc,
        k.markerSp,
        cloned.extra[4] as HandlerSpec,
        newWorld,
        collectWorldSubtreeParents(vm, newWorld),
        k.opName,
        cloned.extra[0] as DelimitedSchedulerObj | undefined,
        cloned.extra[2] as Resolving | undefined,
        cloned.extra[3] as PendingWork | undefined,
        cloned.extra[1] as Array<ResourceGuardObj>,
        k.shotState,
        k.asyncChained,
        owners,
      )
      cont.performedTuple = k.performedTuple
      callerFrame.regs[callerFrame.sp++] = cont
      return 0
    }
    case "Fx.serialize": {
      const k = slots[0] as Value
      const skipHooks = Boolean(slots[1])
      if (!(k instanceof ContinuationObj)) {
        throw typeError("Fx.serialize expects a Continuation.", site)
      }
      if (k.aborted) {
        throw typeError(`Cannot serialize aborted continuation for '${k.opName}'.`, site)
      }
      if (k.spec.oneShot && k.shotState.count > 0) {
        throw typeError(`Cannot serialize consumed one-shot continuation for '${k.opName}'.`, site)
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
    case "Fx.deserialize": {
      const input = slots[0] as Value
      if (!(input instanceof Bytes)) {
        throw typeError("Fx.deserialize expects a Uint8Array produced by Fx.serialize.", site)
      }
      let k: ContinuationObj
      try {
        k = deserializeContinuation(vm, input.bytes)
      } catch (error) {
        // The VM ends a run on a `SnapshotError` (state a forged snapshot left), but these bytes are the program's own
        // input: refusing them is an `Error` it can catch.
        if (error instanceof SnapshotError) throw new PendingThrow("Error", error.message, site)
        throw error
      }
      callerFrame.regs[callerFrame.sp++] = k
      return 0
    }
    case "Fx.delimitedRun": {
      const asyncFn = slots[0] as Value
      if (!(asyncFn instanceof Callable)) {
        throw typeError("Fx.runDelimited expects a function as its first argument.", site)
      }
      vm.pushInternal(internalCode("$vmRunDelimited"), [asyncFn, slots[1], slots[2], slots[3], slots[4], slots[5]], site ?? callerFrame.origin, Mode.CALLER)
      return 1
    }
    case "Fx.delimitedStart": {
      const sched = new DelimitedSchedulerObj(vm.ctx.builtins.DelimitedScheduler, vm.scheduler.activeDelimited)
      vm.scheduler.activeDelimited = sched
      callerFrame.regs[callerFrame.sp++] = sched
      return 0
    }
    case "Fx.delimitedStep": {
      const sched = slots[0] as DelimitedSchedulerObj
      const rawIdx = slots[1] as Value
      const idx = typeof rawIdx === "number" && Number.isInteger(rawIdx) ? rawIdx : 0
      if (idx < 0 || idx >= sched.queue.length) {
        throw rangeError(`Delimited scheduler index ${idx} out of range (0..${sched.queue.length - 1}).`, site)
      }
      vm.scheduler.activeDelimited = sched
      const job = sched.queue.splice(idx, 1)[0]!
      const steps = slots[2]
      if (steps instanceof Arr) {
        const step = new Obj(vm.ctx.builtins.Object)
        define(step, "jobIndex", idx)
        const site = jobSite(job)
        if (site?.loc) {
          const { line, column } = sourceLocation(site)
          define(step, "line", line)
          define(step, "column", column)
        }
        steps.items.push(step)
      }
      callerFrame.regs[callerFrame.sp++] = undefined
      callerFrame.pc++
      vm.scheduler.beginJob(job)
      return 1
    }
    case "Fx.delimitedFinish": {
      const sched = slots[0] as DelimitedSchedulerObj
      const promise = slots[1] as Value
      const report = slots[2] === true
      let value = promise
      let rejected = false
      if (promise instanceof PromiseObj) {
        if (promise.state === "pending") {
          throw new PendingThrow(
            "Error",
            `Delimited async computation did not settle (${sched.queue.length} pending jobs remaining).`,
            site,
          )
        }
        rejected = promise.state === "rejected"
        if (rejected && (!report || promise.result instanceof Interruption || promise.result instanceof ContinuationAbort)) {
          throw promise.result
        }
        value = rejected ? materialize(vm.ctx, promise.result) : promise.result as Value
      }
      // Capture only the returned promise's rejection. Scheduler errors still unwind the region.
      callerFrame.regs[callerFrame.sp++] = report
        ? new Arr(vm.ctx.builtins.Array, [value, slots[3] as Value, rejected])
        : value
      return 0
    }
    case "Fx.delimitedClose": {
      const sched = slots[0] as DelimitedSchedulerObj
      vm.scheduler.closeDelimited(sched)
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

/** The nearest enclosing handler on the job stack with a clause for `op`: its marker frame's index, or -1. */
const findClause = (
  vm: Vm,
  op: { readonly key: string; readonly lexical: boolean },
): { readonly index: number; readonly matched: { readonly clause: Callable; readonly wildcard: boolean } | undefined } => {
  for (let i = vm.handlerDepth === 0 ? -1 : vm.frames.length - 1; i >= 0; i--) {
    const f = vm.frames[i]!
    if (f.mode === Mode.HANDLE) {
      const matched = (f.target as HandlerTarget).spec.match(op.key, op.lexical)
      if (matched !== undefined) return { index: i, matched }
    }
  }
  return { index: -1, matched: undefined }
}

// A full host continuation captures one whole VM. A session also owns its other cells and its
// backing store, neither of which can be handed to the handler. Refuse before crossing arguments
// (which can run guest getters) and on the VM-internal perform path. Guest and tail handlers still work.
const checkHostCapture = (vm: Vm, name: string, site: AstNode | undefined): void => {
  if (vm.sessionCells !== undefined) {
    throw typeError(`Host.fx '${name}' cannot capture a persistent session. Use a guest handler or a tail host effect.`, site)
  }
}

/**
 * What a perform built-in (`Fx.perform`, `$PerformTuple`) called as `callee(...values)` answers. A perform that
 * reaches a full `Host.fx` handler (a named op no handler on the stack takes) crosses its argument to the host
 * here, inside the built-in's call, as a host call's arguments cross: program getters are read first and pending
 * promises waited for when the runtime awaits them, each running the built-in again (see `HostCalls.crossEffectArg`).
 */
const performPush = (
  vm: Vm,
  callee: Value | VmIntrinsic,
  values: Array<Value>,
  opVal: Value,
  arg: Value,
  isTuple: boolean,
  site: AstNode | undefined,
): NativeResult => {
  const hostHandlers = vm.ctx.hostEffectHandlers
  if (hostHandlers.size > 0 && vm.ctx.hosts !== undefined) {
    const op = resolveOpArg(opVal)
    if (op.named && hostHandlers.has(op.name) && findClause(vm, op).index < 0) {
      checkHostCapture(vm, op.name, site)
      const crossed = vm.hosts.crossEffectArg(unwrapHostArg(arg, isTuple), `effect:${op.name}`, callee as Value, values, site)
      if (crossed instanceof Prefetch) return crossed
      if (crossed === ENTERED) return crossed as unknown as NativeResult
      return new Push("Fx.perform", [opVal, arg, isTuple, crossed])
    }
  }
  return new Push("Fx.perform", [opVal, arg, isTuple])
}

const execPerform = (
  vm: Vm,
  callerFrame: Frame,
  opVal: Value,
  arg: Value,
  isTuple: boolean,
  site: AstNode | undefined,
  crossed: { readonly arg: unknown } | undefined,
): number => {
  const op = resolveOpArg(opVal)

  // Search down the active stack for the nearest enclosing Mode.HANDLE that matches `op`.
  const { index: hIdx, matched } = findClause(vm, op)

  // No guest handler found: check full Host.fx continuation handlers first, then tail-resumptive host comodels!
  if (hIdx < 0) {
    if (op.named) {
      const hostArg = unwrapHostArg(arg, isTuple)
      const fullHostHandler = vm.ctx.hostEffectHandlers.get(op.name)
      if (fullHostHandler !== undefined) {
        checkHostCapture(vm, op.name, site)
        // Crossed already by the perform built-in (`performPush`); a perform the VM made itself crosses here, and its
        // argument must be one that crosses at once.
        const hostValue =
          crossed !== undefined
            ? crossed.arg
            : vm.ctx.hosts !== undefined
              ? (vm.hosts.crossEffectArg(hostArg, `effect:${op.name}`, undefined, [], site) as { readonly arg: unknown }).arg
              : hostArg
        vm.pendingHostEffect = {
          opName: op.name,
          arg: hostValue,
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
  // Most runs hold no guards at all, and a released guard is never held again: it leaves the index here.
  for (const [w, guards] of vm.worldGuards.size === 0 ? [] : vm.worldGuards) {
    for (let i = guards.length - 1; i >= 0; i--) if (guards[i]!.released) guards.splice(i, 1)
    if (guards.length === 0) {
      vm.worldGuards.delete(w)
      continue
    }
    if (!isWorldInSubtree(w, target.worldId, vm.worldParents)) continue
    const onPath = isWorldInSubtree(performerWorld, w, vm.worldParents)
    for (const g of guards) {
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
  const work = PendingWork.take(vm, target.spec.isolate, (world) => isWorldInSubtree(world, target.worldId, vm.worldParents))
  const capturedDelimited = vm.scheduler.activeDelimited
  vm.scheduler.activeDelimited = target.savedDelimited

  // Splice the delimited continuation frames above the marker frame.
  const rawSlice = vm.frames.splice(hIdx + 1)
  for (const f of rawSlice) {
    if (f.counted) vm.depth--
  }
  vm.countFrames(rawSlice, -1)

  // Pop the marker frame itself so the handler clause executes in the enclosing handler's dynamic scope.
  vm.frames.pop()
  vm.handlerDepth--
  if (markerFrame.counted) vm.depth--
  vm.setWorld(target.parentWorldId)

  // Snapshot the slice (and its active delimited scheduler + active guards) into an immutable template world.
  const templateWorld = vm.allocateWorld(target.parentWorldId)
  // Keep outside observers and the clause's answer out of the template. Saving k after
  // the clause returns must not turn a pending answer into the clause's value.
  const live = target.asyncSettling
  const answer = live && inAllocationWorld(templateWorld, () => capability(vm.ctx, site))
  const snap = cloneWorldGraph(vm, rawSlice, target.worldId, templateWorld, {
    isolate: target.spec.isolate,
    capture: target.spec,
    enclosing: { env: undefined, delimited: undefined },
    extraRoots: [capturedDelimited, activeGuards, live?.promise.result, work, target.spec],
    substitutions: live && answer ? answerSubstitutions(live, answer) : undefined,
  })
  if (live && answer && live.promise.state !== "pending") {
    answer.done = true
    answer.promise.state = live.promise.state
    answer.promise.result = snap.extra[2]
    vm.scheduler.pending--
  }
  const guardOwners = activeOwners.map((w) => snap.remap(w))
  const worldParents = collectWorldSubtreeParents(vm, templateWorld)

  const continuation = new ContinuationObj(
    vm.ctx.builtins.Continuation,
    snap.frames,
    markerFrame.code,
    target.fromAsyncWake ? findMarkerReturnPc(markerFrame.code) - 1 : markerFrame.pc,
    target.fromAsyncWake ? markerFrame.code.locals : markerFrame.sp,
    snap.extra[4] as HandlerSpec,
    templateWorld,
    worldParents,
    op.name,
    snap.extra[0] as DelimitedSchedulerObj | undefined,
    answer,
    snap.extra[3] as PendingWork | undefined,
    snap.extra[1] as Array<ResourceGuardObj>,
    { count: 0 },
    // Performed in an async job: the frames' cloned promise chain leads on to the body's answer (see `chained`).
    (target.fromAsyncWake || target.chained) && target.asyncSettling !== undefined,
    guardOwners,
  )
  continuation.performedTuple = isTuple && arg instanceof Arr

  const guestArg = wrapGuestArg(vm, arg, isTuple)
  const clauseArgs: Array<Value> = matched!.wildcard ? [guestArg, continuation, op.obj ?? op.name] : [guestArg, continuation]

  // If this Mode.HANDLE was re-installed on a woken async job or .then() callback, settle the outer target directly!
  if (target.fromAsyncWake && target.asyncSettling !== undefined) {
    // The clause takes the marker's place, so it also hands on the answer a resumed shot's marker still owes.
    const answer = markerFrame.answer as Value
    const entered = vm.scheduler.enterSettlingCall(
      undefined,
      matched!.clause,
      undefined,
      clauseArgs,
      Mode.SETTLE,
      target.asyncSettling,
      answer,
      site,
    )
    if (entered === 0) vm.deliverAnswer(markerFrame)
    return 1
  }

  // Standard synchronous/nested case: caller of `Fx.handle` is now at top of `vm.frames` (at its Op.CALL).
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

/** Replaces a continuation's answer target, and the promise it settles, with a branch's own in the branch's clone. */
const answerSubstitutions = (answer: Resolving, own: Resolving): Array<readonly [unknown, unknown]> =>
  [[answer, own], [answer.promise, own.promise]]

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

  // All restored jobs must see the active spec, including shallow operation
  // lookup and any bindings for shared promise handles.
  const shallow = shallowOverride || k.spec.shallow
  const reuse = !shallow && !k.spec.aliases
  const chained = k.asyncChained && k.asyncSettling !== undefined
  const rootMode = k.frames[0]?.mode
  const asyncRoot = rootMode === Mode.ASYNC || rootMode === Mode.SETTLE
  const shotOuter = k.asyncSettling || asyncRoot ? capability(vm.ctx, site) : undefined
  const substitutions = k.asyncSettling ? answerSubstitutions(k.asyncSettling, shotOuter!) : []
  if (reuse) substitutions.push([k.spec, k.spec])
  const cloned = cloneWorldGraph(vm, k.frames, k.worldId, branchWorld, {
    extraParents: k.worldParents,
    isolate: k.spec.isolate,
    extraRoots: [k.savedDelimited, k.guards, k.work, k.asyncSettling?.promise.result, k.spec],
    substitutions,
    enclosing: k.work && { env: captureHandlerEnv(vm, vm.frames.length), delimited: prevDelimited },
  })
  const activeSpec = cloned.extra[4] as HandlerSpec
  if (shallow) {
    activeSpec.clauses.clear()
    Object.assign(activeSpec, { wildcardClause: undefined, shallow: true })
  }
  if (k.asyncSettling && k.asyncSettling.promise.state !== "pending") {
    // A detached job performed after the handler answered. Its own result is irrelevant.
    shotOuter!.done = true
    vm.scheduler.settle(shotOuter!.promise, k.asyncSettling.promise.state === "fulfilled"
      ? { ok: true, value: cloned.extra[3] }
      : { ok: false, error: cloned.extra[3] })
  }
  const clonedSlice = cloned.frames
  ;(cloned.extra[2] as PendingWork | undefined)?.resume(vm)
  const clonedDelimited = cloned.extra[0] as DelimitedSchedulerObj | undefined
  const clonedGuards = cloned.extra[1] as Array<ResourceGuardObj>
  // A generator this shot shares, captured mid-body, runs this shot's copy of the body now: an earlier shot may have
  // left it suspended (at a later `yield`, with that shot's frame) or completed.
  for (const [generator, frame] of cloned.running) {
    // If an earlier shot emptied the queue, this shot's requests are back
    // in progress. New calls must queue behind them, not become the head.
    if (!generator.queue.length && frame.pending) {
      for (const entry of frame.pending) generator.queue.push(entry)
    }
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

  const rootFrame = clonedSlice[0]
  if (chained) {
    // The root frame already handed its answer to its caller before the capture: hand this shot's answer to the marker
    // instead, the moment the root frame returns or awaits.
    if (rootFrame !== undefined && rootFrame.answer === undefined) rootFrame.answer = shotOuter!.promise
  }
  // Before the first await the async root already carries a branch-owned resolving pair.
  // Preserve it: another captured job can refer to the same promise.

  const target = new HandlerTarget(
    activeSpec,
    branchWorld,
    parentWorld,
    prevDelimited,
    shotOuter,
    !asyncRoot && !chained,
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
  vm.countFrames(clonedSlice, 1)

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
  // An already resumed one-shot has run its cleanup. Plain isolated synchronous frames without handlers or guards
  // have nothing to unwind: pruning this branch need not copy its entire captured graph just to discard it.
  if (
    (k.spec.oneShot && k.shotState.count > 0) ||
    (k.spec.isolate && k.guards.length === 0 && k.savedDelimited === undefined &&
      k.asyncSettling === undefined && k.work === undefined &&
      k.frames.every((frame) => frame.mode === Mode.CALLER && frame.code.handlers.length === 0))
  ) {
    callerFrame.regs[callerFrame.sp++] = undefined
    return 0
  }

  const parentWorld = vm.activeWorld
  const abortWorld = vm.allocateWorld(parentWorld)
  const cloned = cloneWorldGraph(vm, k.frames, k.worldId, abortWorld, {
    extraParents: k.worldParents,
    isolate: k.spec.isolate,
    extraRoots: [k.guards, k.work, k.spec.aliases && k.spec],
  })
  const guards = cloned.extra[0] as ResourceGuardObj[]
  const work = cloned.extra[1] as PendingWork | undefined
  // Do not attach ordinary reactions to the abandoned branch. Cleanup can still await a
  // call already in flight. New work it starts uses the scheduler running k.abort().
  if (work) for (const [source, r] of work.waiting) {
    if (r.kind === "settle" && r.host !== undefined) vm.scheduler.attach(source, r)
  }
  const steps = abortSteps(cloned.frames, work, abortWorld)
  for (const [generator, frame] of cloned.running) {
    // The abort still runs this frame's finally. It must not close the
    // generator on a request an already resumed shot is servicing. Steps
    // have followed the frame's promise by now, so detach just the target.
    const head = generator.queue[0]
    if (head && (k.shotState.count > 0 || frame.pending?.[0]?.id !== head.id)) {
      frame.target = undefined
    } else {
      generator.state = "executing"
      generator.frame = undefined
    }
  }
  const barrier = new AbortBarrierTarget(
    parentWorld, abortWorld, steps, reason, k.asyncChained || k.frames[0]?.mode === Mode.ASYNC,
  )
  barrier.spec = cloned.extra[2] as HandlerSpec | undefined
  vm.setWorld(abortWorld)
  vm.pushInternal(
    internalCode("$vmAbortWork"),
    [new Arr(vm.ctx.builtins.Array, guards), reason],
    site ?? callerFrame.origin, Mode.ABORT_BARRIER, barrier,
  )
  return 1
}

/** Called from `Vm.execReturnSlow` when a `Mode.HANDLE` marker frame finishes normally with value `v`. */
export const handleEffectReturn = (vm: Vm, frame: Frame, v: Value): boolean => {
  const target = frame.target as HandlerTarget
  const transformed = frame.mode === Mode.HANDLE_RESULT
  const site = frame.origin
  if (v instanceof PromiseObj && target.spec.aliases) v = vm.scheduler.bound(v)
  vm.frames.pop()
  if (!transformed) vm.handlerDepth--
  if (target.fromAsyncWake) vm.deliverAnswer(frame)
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

  // Woken async handler frame: the inner async frame already settled its promise. Only a marker at the root of a
  // resumed shot (an outer handler captured it) has something to hand on: the shot's answer.
  if (target.fromAsyncWake) return vm.frames.length > 0

  // A synchronous clause runs in the parent scope. Remember its result, never the
  // untransformed body value, so a later background perform sees the same answer.
  if (!transformed && target.spec.returnClause && (target.syncBody || !(v instanceof PromiseObj))) {
    vm.pushInternal(internalCode("$vmHandleCall1"), [target.spec.returnClause, v], site,
      target.asyncSettling ? Mode.HANDLE_RESULT : Mode.CALLER, target.asyncSettling && target)
    return true
  }

  if (target.asyncSettling && v instanceof PromiseObj) {
    const outer = target.asyncSettling
    const spec = target.spec
    const inner = v
    if (target.syncBody && inner.state !== "pending") {
      // The synchronous result is already final, so preserve its identity.
      outer.done = true
      vm.scheduler.markHandled(outer.promise)
      vm.scheduler.settle(outer.promise, inner.state === "fulfilled"
        ? { ok: true, value: inner.result }
        : { ok: false, error: inner.result })
    } else if (!target.syncBody && (spec.returnClause !== undefined || spec.throwClause !== undefined)) {
      vm.scheduler.then(inner, {
        world: target.worldId,
        kind: "handler",
        onFulfilled: spec.returnClause,
        onRejected: spec.throwClause,
        derived: outer,
      })
    } else {
      vm.scheduler.then(inner, { kind: "settle", target: outer, world: target.worldId })
    }
    const caller = vm.frames[vm.frames.length - 1]
    if (caller !== undefined) {
      caller.regs[caller.sp++] = target.syncBody && inner.state !== "pending" ? inner : outer.promise
      caller.pc++
      return true
    }
    return false
  }

  if (target.asyncSettling) {
    target.asyncSettling.done = true
    vm.scheduler.settle(target.asyncSettling.promise, { ok: true, value: v })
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
  const transformed = frame.mode === Mode.HANDLE_RESULT
  const site = frame.origin
  vm.setWorld(target.parentWorldId)
  vm.scheduler.activeDelimited = target.savedDelimited
  vm.release(frame)

  if (interrupted) {
    if (target.asyncSettling !== undefined && !(error instanceof ContinuationAbort)) {
      target.asyncSettling.reject(error)
    }
    return false
  }

  if (!transformed && target.spec.throwClause !== undefined) {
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
        site,
      )
      return true
    }
    vm.pushInternal(
      internalCode("$vmHandleCall1"),
      [target.spec.throwClause, errVal as Value],
      site,
      target.asyncSettling ? Mode.HANDLE_RESULT : Mode.CALLER,
      target.asyncSettling && target,
    )
    return true
  }

  if (target.fromAsyncWake && target.asyncSettling !== undefined) {
    target.asyncSettling.reject(error)
    return vm.frames.length > 0
  }

  // The caller observes the synchronous throw itself. The answer is only a
  // record for any remaining jobs, so it must not generate a second warning.
  if (target.asyncSettling) {
    vm.scheduler.markHandled(target.asyncSettling.promise)
    target.asyncSettling.reject(error)
  }
  return false
}

// --- Authenticated, Validated, Transitive-Unit Delimited Continuation Serialization ---

// v2: bound to the build (`build`), and re-anchored on upstream cd8bc92's codec and bytecode. The format is also the
// seal's domain, so v1 bytes are refused before anything in them is decoded.
const CONTINUATION_FORMAT = "forkscript-continuation-v2"
const MAX_CONTINUATION_BYTES = 2 * 1024 * 1024
const MAX_CONTINUATION_RECORDS = 50_000

type SerializedContinuation = {
  readonly format: typeof CONTINUATION_FORMAT
  /**
   * The writer's `buildId()`: its opcodes, compiler, prelude and codec. Bytes from another build are refused, even
   * under the same key, since their bytecode and records would be read against other tables.
   */
  readonly build: string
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
  const bundledCodes = new Map<string, ReadonlyArray<Code>>()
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
        bundledUnits[uHash] = unitToJson(uHash, unitCodes)
        bundledCodes.set(uHash, unitCodes)
      }
    }
    return [uHash, code.index] as const
  }

  // A reference saved before the first await can depend on outside delivery
  // just as much as a registered wait. Inspect the complete encoded graph,
  // allowing handles already bound to branch-owned control records.
  const pending = new Set<PromiseObj>()
  const bound = new Set<PromiseObj>()
  const worlds = new Set<number>()
  const blocking: Array<string> = []
  const encoded = encode([k], {
    internStrings: false,
    blocking,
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
      if (value instanceof ContinuationObj) {
        worlds.add(value.worldId)
        for (const [world] of value.worldParents) worlds.add(world)
        for (const [source, r] of value.work?.waiting ?? []) {
          if (source.state === "pending" && r.kind === "settle" && r.host !== undefined) {
            throw typeError("Cannot serialize a continuation with a host call still in flight.")
          }
        }
      }
      if (value instanceof HandlerSpec && value.aliases) {
        for (const key of value.aliases.keys()) bound.add(key instanceof Resolving ? key.promise : key)
      }
      if (value instanceof PromiseObj && value.state === "pending") pending.add(value)
      if (typeof value === "object" && "kind" in value && "tag" in value && typeof value.tag === "number") {
        throw typeError("A portable continuation cannot carry pending work bound to a session cell.")
      }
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

  for (const source of pending) {
    if (!worlds.has(source.world) && !bound.has(source)) {
      throw typeError("Cannot serialize a continuation holding a pending outside promise.")
    }
  }
  if (blocking.length > 0) {
    throw typeError(
      `Cannot serialize continuation for '${k.opName}' while it holds a response from ${[...new Set(blocking)].join(", ")} whose body is still live.`,
    )
  }
  if (encoded.records.length > MAX_CONTINUATION_RECORDS) {
    throw rangeError(
      `Continuation for '${k.opName}' holds ${encoded.records.length} objects; at most ${MAX_CONTINUATION_RECORDS} can be serialized.`,
    )
  }
  const payload: SerializedContinuation = {
    format: CONTINUATION_FORMAT,
    build: buildId(),
    units: bundledUnits,
    roots: encoded.roots,
    records: encoded.records,
  }
  // The reader's checks, so `toBytes()` never returns bytes `fromBytes()` refuses: no record kind a continuation can't
  // hold, and every bundled unit within the reader's bounds (its hash is computed from these very codes).
  const refuse = (msg: string): never => {
    throw typeError(`Continuation for '${k.opName}' cannot be serialized: ${msg}`)
  }
  screenContinuationRecords(encoded.records, refuse)
  for (const codes of bundledCodes.values()) validateCodeUnit(codes, refuse)
  const json = JSON.stringify(payload)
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
  if (payload.build !== buildId()) fail("sealed by another build of forkscript (its bytecode or record layout differ).")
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
    stagedUnits.set(uHash, unitFromJson(uHash, rawList, fail))
  }

  // Stage 1.5: Pre-screen records so payloads can NEVER mutate live intrinsics, anchors, or host bridges!
  screenContinuationRecords(payload.records, fail)

  // Stage 2: Decode the graph with ZERO writable runtime anchors, no host decode hooks, and restricted specs!
  const ctx = vm.ctx
  const preludeCodes = compiledPrelude().codes
  const internalCodes = getInternalPrelude().codes
  const badOps: Array<string> = []
  const continuations: Array<ContinuationObj> = []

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
          const problem = op instanceof EffectNamespaceObj ? effectNamespaceProblem(op) : effectOpProblem(op)
          if (problem !== undefined) badOps.push(problem)
        }, (k) => continuations.push(k)),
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
  if (typeof k.performedTuple !== "boolean") fail("continuation tuple flag is invalid.")
  if (!isCount(k.used) || typeof k.shotState !== "object" || k.shotState === null || !isCount(k.shotState.count)) {
    fail("continuation shot counts are invalid.")
  }
  const donorParents = new Map<number, number>()
  // The imported continuation's own record comes first; one it refers to only adds worlds that record doesn't have.
  for (const each of [k, ...continuations]) {
    if (!isWorldId(each.worldId) || each.worldId === 0) fail("continuation world is invalid.")
    if (!Array.isArray(each.worldParents)) fail("continuation world ancestry is invalid.")
    for (const pair of each.worldParents as ReadonlyArray<unknown>) {
      if (!Array.isArray(pair) || pair.length !== 2 || !isWorldId(pair[0]) || !isWorldId(pair[1]) || pair[0] === 0) {
        fail("continuation world ancestry is invalid.")
      }
      if (!donorParents.has(pair[0])) donorParents.set(pair[0], pair[1])
    }
  }
  const detachedRoots = new Set<number>()
  for (const { worldId } of continuations) {
    if (!isWorldInSubtree(worldId, k.worldId, donorParents)) detachedRoots.add(worldId)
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

  // A delivered host result is now data. Import it as an owned world so future shots can
  // copy it even though the original call was deliberately kept outside the template.
  if (k.work instanceof PendingWork) {
    for (const [source, r] of k.work.waiting) {
      if (r.kind !== "settle" || r.host === undefined) continue
      if (source.state === "pending") fail("a host result is still pending.")
      if (source.world !== 0 && !donorParents.has(source.world)) donorParents.set(source.world, k.worldId)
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
      detached: { roots: detachedRoots, parent: vm.activeWorld },
      extraRoots: [k.savedDelimited, k.guards, k.asyncSettling, k.spec, k.work],
      sink,
    })
  } catch (err) {
    if (err instanceof SnapshotError) throw err
    fail(`could not be imported (${err instanceof Error ? err.message : String(err)}).`)
  }
  // Owners outside the donor subtree have no receiver world: those guards fall back to the world they were made in.
  const importedGuards = remapped.extra[1] as Array<ResourceGuardObj>
  const importedOwners = k.guards.map((_, i) => {
    const owner = (guardOwners as ReadonlyArray<number> | undefined)?.[i]
    const mapped = owner === undefined ? vm.activeWorld : remapped.remap(owner)
    return mapped !== vm.activeWorld ? mapped : importedGuards[i]!.world
  })
  const stagedParents = new Map(sink.worlds)
  const cont = new ContinuationObj(
    vm.ctx.builtins.Continuation,
    remapped.frames,
    k.markerCode,
    k.markerPc,
    k.markerSp,
    remapped.extra[3] as HandlerSpec,
    freshRootWorld,
    // The staged worlds in the imported continuation's subtree are its ancestry record.
    sink.worlds.filter(([child]) => isWorldInSubtree(child, freshRootWorld, stagedParents)),
    k.opName,
    remapped.extra[0] as DelimitedSchedulerObj | undefined,
    remapped.extra[2] as Resolving | undefined,
    remapped.extra[4] as PendingWork | undefined,
    importedGuards,
    { count: k.shotState.count },
    k.asyncChained === true,
    importedOwners,
  )
  // Shots taken before serialization still count (one-shot and fork enforcement read them).
  cont.used = k.used
  cont.performedTuple = k.performedTuple

  // Stage 5: Everything passed: commit staged code units, worlds, and scheduler counters at once.
  for (const [uHash, unitCodes] of stagedUnits) {
    const srcId = `unit:${uHash}`
    if (!vm.sourceCodes.has(srcId)) vm.sourceCodes.set(srcId, unitCodes)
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
  // An `Fx.define` namespace's lexical op is its capability and the op's own name: `<capability>.pick` for `Nav.pick`.
  const capability = LEXICAL_OP_KEY_PATTERN.exec(op.key)
  if (capability === null || (capability[1] !== undefined && !op.name.endsWith(capability[1]))) {
    return `lexical effect op '${op.name}' is not a well-formed capability.`
  }
  return undefined
}

const LEXICAL_KEY_PATTERN = /^\0eff-cap:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const LEXICAL_OP_KEY_PATTERN = /^\0eff-cap:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[^]+)?$/

/**
 * Restricted class specs safe for untrusted guest continuation deserialization: a job stack's own classes (checked as a
 * full snapshot checks them) and the effect classes, and nothing that reaches the VM, its scheduler, the interpreter or
 * the host bridge. `checkOp` sees every decoded effect op, and
 * `sawContinuation` every decoded continuation, before the graph is complete.
 */
const continuationOnlySpecs = (
  checkOp?: (op: EffectOpObj | EffectNamespaceObj) => void,
  sawContinuation?: (k: ContinuationObj) => void,
): ReadonlyArray<ClassSpec> => [
  ...frameClassSpecs(),
  ...effectClassSpecs().map((spec) =>
    checkOp !== undefined && (spec.name === "EffectOpObj" || spec.name === "EffectNamespaceObj")
      ? { ...spec, reset: (op: never) => checkOp(op as EffectOpObj | EffectNamespaceObj) }
      : sawContinuation !== undefined && spec.name === "ContinuationObj"
        ? { ...spec, reset: (k: never) => sawContinuation(k as ContinuationObj) }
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
    constants: { tag: "FxOp" },
  },
  {
    name: "EffectNamespaceObj",
    ctor: EffectNamespaceObj,
    fields: ["namespace", "prefix", "lexical", "call", "opProto", "fnProto"],
    obj: true,
    constants: { tag: "FxNamespace" },
  },
  {
    name: "SharedCellObj",
    ctor: SharedCellObj,
    fields: ["value"],
    obj: true,
    constants: { tag: "SharedCell" },
  },
  { name: "FinallyTarget", ctor: FinallyTarget, fields: ["scheduler", "made", "site", "outcome"] },
  { name: "AsyncFromSyncCloseTarget", ctor: AsyncFromSyncCloseTarget, fields: ["made", "reason"] },
  { name: "PendingWork", ctor: PendingWork, fields: ["ready", "waiting", "parked", "tasks"] },
  {
    name: "HandlerSpec",
    ctor: HandlerSpec,
    fields: ["clauses", "wildcardClause", "returnClause", "throwClause", "shallow", "isolate", "oneShot", "aliases", "copiedAliases", "exposedResolvers"],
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
      "syncBody",
      "fromAsyncWake",
      "chained",
    ],
  },
  {
    name: "HandlerEnv",
    ctor: HandlerEnv,
    fields: ["spec", "worldId", "parent", "asyncSettling", "savedDelimited"],
  },
  {
    name: "ContinuationAbort",
    ctor: ContinuationAbort,
    fields: ["reason", "pc", "start", "done", "generator"],
  },
  {
    name: "AbortBarrierTarget",
    ctor: AbortBarrierTarget,
    fields: ["parentWorldId", "worldId", "steps", "reason", "asyncRoot", "done", "spec"],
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
    fields: ["queue", "tasks", "active", "prevDelimited", "unhandled"],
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
      "work",
      "guards",
      "shotState",
      "asyncChained",
      "guardOwners",
      "performedTuple",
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
  add("$AbortMore", () => (vm.frames[vm.frames.length - 1]!.target as AbortBarrierTarget).steps.length !== 0)
  add("$AbortNext", () => new Push("Fx.abortNext", []))
  // A namespace operation's perform: its arguments travel as one tuple (see `ContinuationObj.performedTuple`).
  const performTuple: VmIntrinsic = new VmIntrinsic("$PerformTuple", ([op, args]) =>
    performPush(vm, performTuple, [op, args], op, args, true, vm.currentSite()),
  )
  map.set("$PerformTuple", performTuple)
  // Whether `k` was captured by a namespace operation's perform, so its argument is the VM's tuple box.
  add("$IsPerformedTuple", ([k]) => k instanceof ContinuationObj && k.performedTuple)
  // `Fx.runDelimited`'s scheduling question, performed by the VM itself so a program can't redirect it.
  add("$DelimitedSchedule", ([count]) => new Push("Fx.perform", [scheduleOp(vm), count, false]))
  // The SDK's (`Fx.define`, `Fx.handler`, `Fx.use`, ...) own way to the effect operations, which a program that
  // rewrites its `Fx` global can't redirect.
  add("$EffectOp", ([name, named]) => new Push("Fx.op", [name, Boolean(named)]))
  add("$Handle", ([body, handlers, options]) => new Push("Fx.handle", [body, handlers, options]))
  // `Fx.define`: a namespace that makes its operations as they are read.
  add("$EffectNamespace", ([namespace, lexical]) => {
    const builtins = vm.ctx.builtins
    const name = namespace as string
    const previous = setActiveWorld(0)
    try {
      return new EffectNamespaceObj(
        builtins.Object,
        name,
        lexical === true ? `${LEXICAL_KEY_PREFIX}${crypto.randomUUID()}` : name,
        lexical === true,
        vm.ctx.prelude.fn("effNamespaceOpCall"),
        builtins.EffectOp,
        builtins.Function,
      ).seal()
    } finally {
      setActiveWorld(previous)
    }
  })
  add("$IsEffectNamespace", ([value]) => value instanceof EffectNamespaceObj)
  add("$NamespaceName", ([ns]) => (ns as EffectNamespaceObj).namespace)
  // The op a namespace's operation `name` performs, or undefined for a name it reserves (see `NAMESPACE_RESERVED`).
  add("$NamespaceOp", ([ns, name]) => (ns as EffectNamespaceObj).op(name as string))
  add("$Shared", ([initial]) => new SharedCellObj(vm.ctx.builtins.SharedCell, initial))
  // $Move(value, value = undefined) clears a dead register before entering another frame.
  add("$Move", ([value]) => value)
  add("$RunDelimited", (args) => new Push("Fx.delimitedRun", args))
  add("$RandomState", () => vm.mathState?.toString())
  add("$RestoreRandom", ([state]) => restoreRandom(vm, state))
  add("$ScheduleOp", () => scheduleOp(vm))
  add("$ResumeDirect", ([k, val, shallow, asThrow]) =>
    new Push("Fx.resume", [k, val, Boolean(shallow), true, Boolean(asThrow)]),
  )
  add("$SerializeDirect", ([k]) => new Push("Fx.serialize", [k, true]))
  add("$DelimitedStart", () => new Push("Fx.delimitedStart", []))
  add("$DelimitedObserve", ([promise]) => {
    if (promise instanceof PromiseObj) vm.scheduler.markHandled(promise)
    return undefined
  })
  add("$DelimitedCount", ([sched]) => {
    const s = sched as DelimitedSchedulerObj
    if (s.active) vm.scheduler.activeDelimited = s
    return s.queue.length
  })
  add("$TaskCount", ([sched]) => (sched as DelimitedSchedulerObj).tasks.length)
  add("$TakeTask", ([sched, index, steps]) => {
    const tasks = (sched as DelimitedSchedulerObj).tasks
    const pick = typeof index === "number" && Number.isInteger(index) ? index : 0
    if (pick < 0 || pick >= tasks.length) throw rangeError("Invalid task index.")
    const task = tasks.splice(pick, 1)[0]!
    if (steps instanceof Arr) {
      const step = new Obj(vm.ctx.builtins.Object)
      define(step, "jobIndex", pick)
      define(step, "task", task.label)
      steps.items.push(step)
    }
    return task.run
  })
  add("$DelimitedStep", ([sched, pick, steps]) => new Push("Fx.delimitedStep", [sched, pick, steps]))
  add("$DelimitedFinish", (args) => new Push("Fx.delimitedFinish", args))
  add("$DelimitedClose", ([sched]) => new Push("Fx.delimitedClose", [sched]))
}

// The `Fx.Schedule` op of each runtime's `Fx` global, which `$DelimitedSchedule` performs.
const scheduleOps = new WeakMap<object, EffectOpObj>()
const scheduleOp = (vm: Vm): Value => scheduleOps.get(vm.ctx) ?? SCHEDULE_OP_NAME

// --- Guest Globals: `Fx` & `Continuation` ---

export const continuationGlobal = <R>(ctx: Interpreter<R>): Obj => {
  const builtins = ctx.builtins
  const contObj = new Obj(builtins.Object)
  define(
    contObj,
    "fromBytes",
    native(builtins, {
      name: "fromBytes",
      length: 1,
      call: (_, args) => new Push("Fx.deserialize", [args[0]]),
    }),
    hidden,
  )
  return contObj
}

const restoreRandom = (vm: Vm, state: Value): undefined => {
  if (vm.mathState === undefined && state === undefined) return
  if (vm.mathState === undefined || typeof state !== "string" ||
      !/^(0|[1-9][0-9]{0,19})$/.test(state) || BigInt(state) >= 1n << 64n) {
    throw rangeError("Invalid deterministic random state.")
  }
  vm.mathState = BigInt(state)
}

export const fxGlobal = <R>(ctx: Interpreter<R>): Obj => {
  const builtins = ctx.builtins

  // EffectOp.prototype
  const opSelf = (thisValue: Value, method: string): EffectOpObj =>
    receiver(EffectOpObj, thisValue, `FxOp.prototype.${method}`)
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
    ["resume", 1, (thisValue, args) => new Push("Fx.resume", [contSelf(thisValue, "resume"), args[0], false])],
    [
      "resumeShallow",
      1,
      (thisValue, args) => new Push("Fx.resume", [contSelf(thisValue, "resumeShallow"), args[0], true]),
    ],
    ["throw", 1, (thisValue, args) => new Push("Fx.throw", [contSelf(thisValue, "throw"), args[0]])],
    ["abort", 1, (thisValue, args) => new Push("Fx.abort", [contSelf(thisValue, "abort"), args[0]])],
    ["clone", 0, (thisValue) => new Push("Fx.clone", [contSelf(thisValue, "clone")])],
    ["toBytes", 0, (thisValue) => new Push("Fx.serialize", [contSelf(thisValue, "toBytes")])],
  ])
  defineAccessor(builtins.Continuation, "used", (thisValue) => contSelf(thisValue, "used").used)
  defineAccessor(builtins.Continuation, "aborted", (thisValue) => contSelf(thisValue, "aborted").aborted)
  defineAccessor(builtins.Continuation, "op", (thisValue) => contSelf(thisValue, "op").opName)
  defineAccessor(builtins.Continuation, "oneShot", (thisValue) => contSelf(thisValue, "oneShot").spec.oneShot)

  // Fx namespace object
  const effectObj = new Obj(builtins.Object)
  methods(builtins, effectObj, [
    ["randomState", 0, () => ctx.vm.mathState?.toString()],
    ["restoreRandomState", 1, (_, [state]) => restoreRandom(ctx.vm, state)],
    ["enqueueTask", 2, (_, [label, run]) => {
      const sched = ctx.vm.scheduler.activeDelimited
      if (!sched?.active || typeof label !== "string" || !(run instanceof Callable)) {
        throw typeError("Fx.enqueueTask expects a label and callback inside a delimited scheduler.")
      }
      sched.tasks.push({ label, run, world: ctx.vm.activeWorld })
      return undefined
    }],
  ])
  define(effectObj, "wildcard", WILDCARD_KEY, readonly)
  const schedule = new EffectOpObj(builtins.EffectOp, SCHEDULE_OP_NAME, SCHEDULE_OP_NAME, true)
  scheduleOps.set(ctx, schedule)
  define(effectObj, "Schedule", schedule, readonly)
  define(
    effectObj,
    "op",
    native(builtins, {
      name: "op",
      length: 1,
      call: (_, args) => {
        const name = args[0]
        if (typeof name !== "string" || name.length === 0) {
          throw typeError("Fx.op expects a non-empty string name.")
        }
        const opts = args[1]
        const named = opts instanceof Obj ? Boolean(get(opts, "named")) : false
        return new Push("Fx.op", [name, named])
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
          throw typeError("Fx.named expects a non-empty string name.")
        }
        return new Push("Fx.op", [name, true])
      },
    }),
    hidden,
  )
  const perform: Native = native(builtins, {
    name: "perform",
    length: 2,
    call: (_, args, site) => performPush(ctx.vm, perform, args, args[0], args[1], false, site),
  })
  define(effectObj, "perform", perform, hidden)
  define(
    effectObj,
    "handle",
    native(builtins, {
      name: "handle",
      length: 3,
      call: (_, args) => new Push("Fx.handle", [args[0], args[1], args[2]]),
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
        return new Push("Fx.handle", [args[0], args[1], opts])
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
      call: (_, args) => new Push("Fx.guard", [args[0]]),
    }),
    hidden,
  )
  define(
    effectObj,
    "runDelimited",
    native(builtins, {
      name: "runDelimited",
      length: 1,
      call: (_, args) => new Push("Fx.delimitedRun", [args[0]]),
    }),
    hidden,
  )
  define(
    effectObj,
    "serialize",
    native(builtins, {
      name: "serialize",
      length: 1,
      call: (_, args) => new Push("Fx.serialize", [args[0], false]),
    }),
    hidden,
  )
  define(
    effectObj,
    "deserialize",
    native(builtins, {
      name: "deserialize",
      length: 1,
      call: (_, args) => new Push("Fx.deserialize", [args[0]]),
    }),
    hidden,
  )
  return effectObj
}
