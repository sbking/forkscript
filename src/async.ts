import { inAllocationWorld } from "./world.js"
import type { AbortBarrierTarget } from "./abort.js"
import type { Diagnostic } from "./runtime/model.js"
import { normalizeError, locate } from "./runtime/errors.js"
import { checkLiveObjects } from "./snapshot.js"
import { MAX_PENDING_PROMISES } from "./runtime/limits.js"
import { type AstNode, IteratorSymbol, rangeError, typeError } from "./runtime/model.js"
import {
  access,
  Arr,
  BoundFn,
  type Callable,
  Fn,
  GetterCall,
  isProgramAccessor,
  lookup,
  peek,
  iteratorResult,
  Obj,
  Position,
  PromiseObj,
  Resolver,
  type Value,
} from "./runtime/objects.js"
import { builtinCursor, isThenable } from "./runtime/operations.js"
import { adoptThenable, capability, finishCombination, react } from "./runtime/promises.js"
import { describeValue, typeofValue } from "./runtime/references.js"
import { abrupt, type Completion, Interruption, Invoke, MAX_CALL_DEPTH, normal } from "./runtime/signals.js"
import { Combination, type Job, type Reaction, Resolving } from "./scheduler.js"
import { internalCode, VmIntrinsic } from "./prelude/internal.js"
import { CodeFlags } from "./opcodes.js"
import {
  captureHandlerEnv,
  cloneWorldGraph,
  ContinuationAbort,
  type DelimitedSchedulerObj,
  type HandlerEnv,
  type HandlerTarget,
  restoreHandlerEnv,
} from "./effects.js"
import { type Frame, type FrameMode, Mode, type Vm } from "./vm.js"

export type SettlingTarget = {
  resolve(value: Value): void
  reject(reason: unknown): void
}

/**
 * Target for a `Promise.prototype.finally` cleanup frame running in `Mode.SETTLE`.
 * When the cleanup completes with `result`, chains `finallyCleaned` and `finallyOutcome` reactions.
 */
export class FinallyTarget implements SettlingTarget {
  constructor(
    readonly scheduler: VmScheduler,
    readonly made: Resolving,
    readonly site: AstNode | undefined,
    readonly outcome: Completion,
  ) {}

  resolve(result: Value): void {
    const after = this.scheduler.promiseResolve(result)
    const derived = capability(this.scheduler.vm.ctx, this.site)
    this.scheduler.then(after, { kind: "finallyCleaned", target: derived })
    this.scheduler.then(derived.promise, {
      kind: "finallyOutcome",
      target: this.made,
      outcome: this.outcome,
    })
  }

  reject(reason: unknown): void {
    this.made.reject(reason)
  }
}

/**
 * Target for `$vmAsyncFromSyncClose`: regardless of whether `iterator.return()` succeeds or throws,
 * the original rejection reason wins.
 */
export class AsyncFromSyncCloseTarget implements SettlingTarget {
  constructor(
    readonly made: Resolving,
    readonly reason: unknown,
  ) {}

  resolve(_value: Value): void {
    this.made.reject(this.reason)
  }

  reject(_error: unknown): void {
    this.made.reject(this.reason)
  }
}

const withTag = <T extends object>(item: T, tag: number | undefined): T & { tag?: number } =>
  tag === undefined ? item : { ...item, tag }

export type Parked = {
  readonly promise: PromiseObj
  readonly node: AstNode | undefined
  readonly result: Value
  readonly tag?: number
}

// Main-queue rejections retain their promise identity. For a closed scope
// keep only its id, so a late handler can still retract the warning without
// keeping the discarded shot and its rejection payload alive.
type WarningKey = PromiseObj | number
const warningId = (key: WarningKey) => typeof key === "number" ? key : key.id

// Branch copies of a rejection share one immutable diagnostic. Report it
// once if any completed schedule left it unhandled.
const orderedWarnings = (entries: Array<readonly [WarningKey, Diagnostic]>): Diagnostic[] =>
  [...new Set(entries.sort(([a], [b]) => warningId(a) - warningId(b)).map(([, diagnostic]) => diagnostic))]

export class VmScheduler {
  intrinsicThen: Callable | undefined
  readonly parked = new Map<Frame, Parked>()
  // Reverse edges only for work under handlers. An await or a .then can be the only reference
  // from a handled computation to an outside promise. Its reactions alone point the wrong way.
  waiting?: Map<Reaction, PromiseObj>
  readonly queue: Array<Job> = []
  head = 0
  // An upper bound between graph walks. Recount at the boundary every time: a
  // previously live template or report can become unreachable after any return.
  pending = 0

  chargePending(count: number, extra?: readonly unknown[]): void {
    if (this.pending + count > MAX_PENDING_PROMISES) {
      checkLiveObjects(this.vm, undefined, extra)
      if (this.pending + count > MAX_PENDING_PROMISES) {
        throw rangeError(
          `Too many pending promises (limit ${MAX_PENDING_PROMISES}); await promises before creating more.`,
        )
      }
    }
    this.pending += count
  }

  nextID = 0
  readonly unhandled = new Map<WarningKey, Diagnostic>()
  readonly unhandledTags = new Map<WarningKey, number>()
  /** Active delimited sub-scheduler when running inside `Fx.runDelimited(...)`. */
  activeDelimited: DelimitedSchedulerObj | undefined = undefined

  constructor(readonly vm: Vm) {}

  get hasJobs(): boolean {
    return this.head < this.queue.length
  }

  newPromise(): PromiseObj {
    this.chargePending(1)
    return new PromiseObj(this.vm.ctx.builtins.Promise, this.nextID++)
  }

  resolving(promise: PromiseObj, site?: AstNode): Resolving {
    return new Resolving(this, promise, site)
  }

  markHandled(promise: PromiseObj): void {
    promise.handled = true
    if (promise.state === "rejected") {
      for (let scope = this.activeDelimited; scope; scope = scope.prevDelimited) {
        if (scope.unhandled.delete(promise)) return
      }
      const key = this.unhandled.has(promise) ? promise : promise.id
      this.unhandled.delete(key)
      this.unhandledTags.delete(key)
    }
  }

  private warn(id: WarningKey, diagnostic: Diagnostic): void {
    this.unhandled.set(id, diagnostic)
    if (this.vm.activeTag !== undefined) this.unhandledTags.set(id, this.vm.activeTag)
  }

  closeDelimited(scope: DelimitedSchedulerObj): void {
    scope.active = false
    if (this.activeDelimited === scope) this.activeDelimited = scope.prevDelimited
    // Only unresolved diagnostics leave a completed shot. In particular the
    // original scheduler captured by a fork never contributes warnings.
    const outer = this.runningDelimited()
    for (const [promise, diagnostic] of scope.unhandled) {
      if (outer) outer.unhandled.set(promise, diagnostic)
      else this.warn(promise.id, diagnostic)
    }
    scope.unhandled.clear()
  }

  /** Resolve a handle read through shared guest state to this shot's control record. */
  bound<T extends PromiseObj | Resolving>(handle: T): T {
    const vm = this.vm
    if (vm.handlerDepth === 0 && vm.abortDepth === 0) return handle
    for (let i = vm.frames.length - 1; i >= 0; i--) {
      const f = vm.frames[i]!
      if (f.mode !== Mode.HANDLE && f.mode !== Mode.ABORT_BARRIER) continue
      const value = (f.target as HandlerTarget | AbortBarrierTarget).spec?.aliases?.get(handle)
      if (value) return value as T
    }
    return handle
  }

  guestResolver(handle: Resolving): Resolving {
    const current = this.bound(handle)
    // Before capture these entries only root a pending capability. Once it has
    // been invoked, the live promise or its adoption job carries its own state.
    if (current === handle && !handle.done && this.vm.handlerDepth !== 0) {
      for (const f of this.vm.frames) {
        if (f.mode !== Mode.HANDLE) continue
        const aliases = (f.target as HandlerTarget).spec.aliases
        aliases?.delete(handle)
        aliases?.delete(handle.promise)
      }
    }
    return current
  }

  /** An executor can stash both functions in a shared object before any observer exists. */
  expose(made: Resolving): void {
    if (this.vm.handlerDepth === 0) return
    for (const f of this.vm.frames) {
      if (f.mode !== Mode.HANDLE) continue
      const spec = (f.target as HandlerTarget).spec
      if (spec.isolate) continue
      const aliases = spec.aliases ??= new Map()
      aliases.set(made, made)
      aliases.set(made.promise, made.promise)
    }
  }

  then(promise: PromiseObj, reaction: Reaction): void {
    if (reaction.tag === undefined && this.vm.activeTag !== undefined) reaction.tag = this.vm.activeTag
    if (this.vm.worldCounter === 0 && !this.activeDelimited) return this.attach(promise, reaction)
    if (this.vm.activeWorld !== 0) promise = this.bound(promise)
    let attached = reaction
    if ((reaction.kind === "handler" || reaction.kind === "finally") && reaction.handlerEnv === undefined) {
      const env = captureHandlerEnv(this.vm, this.vm.frames.length)
      if (env !== undefined) attached = { ...reaction, handlerEnv: env }
    }
    // The delimited scheduler running now owns the reaction: its job runs there, whoever settles the promise.
    const owner = this.runningDelimited()
    if (owner !== undefined) attached.owner = owner
    const world = attached.world ?? (attached.kind === "settle" ? attached.target.promise.world : this.vm.activeWorld)
    if (world !== 0) {
      attached.world = world
      attached.order = this.nextID++
    }
    this.attach(promise, attached)
  }

  /** Reattach a cloned registration without capturing the resuming clause's handlers or scheduler. */
  attach(promise: PromiseObj, attached: Reaction): void {
    if (promise.state === "pending") {
      if (attached.world !== undefined) (this.waiting ??= new Map()).set(attached, promise)
      promise.reactions.push(attached)
    } else {
      const settled = promise.state === "fulfilled" ? normal(promise.result) : abrupt(promise.result)
      this.queueReaction(promise, attached, settled)
    }
    this.markHandled(promise)
  }

  /** The delimited sub-scheduler that new jobs go to now, if one is running. */
  private runningDelimited(): DelimitedSchedulerObj | undefined {
    const active = this.activeDelimited
    return active !== undefined && active.active ? active : undefined
  }

  /**
   * Queues a job for the scheduler that owns it: `owner`, or (once it has closed) the nearest one it ran inside that
   * is still running, or the main queue.
   */
  enqueueOwned(owner: DelimitedSchedulerObj | undefined, job: Job): void {
    let target = owner
    while (target !== undefined && !target.active) target = target.prevDelimited
    if (target !== undefined) target.queue.push(job)
    else this.queue.push(job)
  }

  private queueReaction(source: PromiseObj, reaction: Reaction, settled: Completion): void {
    // A promise retained by a sibling can settle after this cell finished or was cancelled.
    // Its detached jobs must never run against a later cell's bindings or the base run id.
    if (reaction.tag !== undefined && !this.vm.hosts.cellRunIds.has(reaction.tag)) return
    if (reaction.kind === "settle" && reaction.host !== undefined) {
      return this.deliverHost(source, reaction, settled)
    }
    this.enqueueOwned(reaction.owner, withTag({ kind: "reaction", reaction, settled }, reaction.tag))
  }

  private deliverHost(source: PromiseObj, reaction: Extract<Reaction, { kind: "settle" }>, settled: Completion): void {
    // Publish the already adopted outcome directly. Re-resolving a thenable or
    // invoking the host again would run user code a second time.
    const target = reaction.target.promise
    const data = settled.ok ? settled.value : settled.error
    const value = reaction.host && data !== null && typeof data === "object"
      ? cloneWorldGraph(this.vm, [], source.world, target.world, { extraRoots: [data] }).extra[0]
      : data
    reaction.target.done = true
    this.settle(target, settled.ok ? normal(value) : abrupt(value))
  }

  detach(promise: PromiseObj, reaction: Reaction): void {
    this.waiting?.delete(reaction)
    const index = promise.reactions.indexOf(reaction)
    if (index >= 0) promise.reactions.splice(index, 1)
  }

  promiseResolve(value: Value): PromiseObj {
    if (value instanceof PromiseObj) return value
    const promise = this.newPromise()
    this.resolveWith(promise, value)
    return promise
  }

  reject(promise: PromiseObj, reason: unknown): void {
    this.settle(promise, abrupt(reason))
  }

  resolveWith(promise: PromiseObj, resolution: Value, site?: AstNode): void {
    if (this.vm.activeWorld !== 0 && resolution instanceof PromiseObj) resolution = this.bound(resolution)
    if (resolution === promise) {
      const cycle = typeError("Chaining cycle detected: a promise cannot resolve with itself.", site)
      this.settle(promise, abrupt(cycle))
      return
    }
    if (!(resolution instanceof Obj)) {
      this.settle(promise, normal(resolution))
      return
    }
    const then = access(resolution, "then")
    // A program getter and a user-defined then run under the handlers in force at adoption. Neither the
    // eventual settlement context nor the current main queue determines which cell owns their jobs.
    if (then instanceof GetterCall) {
      const handlerEnv = captureHandlerEnv(this.vm, this.vm.frames.length)
      return this.enqueue({ kind: "thenable-get", promise, thenable: resolution, handlerEnv })
    }
    if (typeofValue(then) !== "function") return this.settle(promise, normal(resolution))
    const handlerEnv = then === this.intrinsicThen ? undefined : captureHandlerEnv(this.vm, this.vm.frames.length)
    this.enqueue({ kind: "thenable", promise, thenable: resolution, then, handlerEnv, site })
  }

  settle(promise: PromiseObj, completion: Completion): void {
    if (promise.state !== "pending") return
    this.pending--
    promise.state = completion.ok ? "fulfilled" : "rejected"
    promise.result = completion.ok ? completion.value : completion.error
    const reactions = promise.reactions
    promise.reactions = []
    if (
      !completion.ok && !promise.handled && !(completion.error instanceof Interruption) &&
      // The end of a branch `k.abort()` abandoned, not a failure of the program.
      !(completion.error instanceof ContinuationAbort)
    ) {
      const failure = normalizeError(completion.error)
      const diagnostic = {
        ...failure,
        message: `Unhandled rejection from an un-awaited promise: ${failure.message}`,
      }
      const scope = this.runningDelimited()
      if (scope) scope.unhandled.set(promise, diagnostic)
      else this.warn(promise, diagnostic)
    }
    for (const reaction of reactions) {
      if (reaction.world !== undefined) this.waiting?.delete(reaction)
      this.queueReaction(promise, reaction, completion)
    }
  }

  /** Queues a job made now: in the running delimited sub-scheduler, if there is one, else the main queue. */
  enqueue(job: Job): void {
    if (job.kind === "cell") this.queue.push(job)
    else {
      const world = job.kind === "reaction" ? this.vm.activeWorld : job.promise.world
      if (world !== 0) job.world = world
      this.enqueueOwned(this.runningDelimited(), withTag(job, this.vm.activeTag))
    }
  }

  dequeue(): Job | undefined {
    if (this.head === this.queue.length) {
      if (this.head > 0) {
        this.queue.length = 0
        this.head = 0
      }
      return undefined
    }
    const job = this.queue[this.head++]
    if (this.head > 4096 && this.head * 2 > this.queue.length) {
      this.queue.splice(0, this.head)
      this.head = 0
    }
    return job
  }

  compact(): void {
    this.queue.splice(0, this.head)
    this.head = 0
  }

  park(
    frames: Array<Frame>,
    promise: PromiseObj,
    node: AstNode | undefined,
    result: Value,
    handlerEnv?: HandlerEnv | undefined,
  ): void {
    this.parked.set(frames[0]!, withTag({ promise, node, result }, this.vm.activeTag))
    this.then(promise, { kind: "await", frames, handlerEnv })
  }

  hasJobsFor(tag: number): boolean {
    for (let i = this.head; i < this.queue.length; i++) {
      if (this.queue[i]!.tag === tag) return true
    }
    return false
  }

  diagnosticsFor(tag: number): Array<Diagnostic> {
    const matched: Array<readonly [WarningKey, Diagnostic]> = []
    for (const [promise, diagnostic] of this.unhandled) {
      if (this.unhandledTags.get(promise) !== tag) continue
      matched.push([promise, diagnostic])
    }
    for (const [promise] of matched) {
      this.unhandled.delete(promise)
      this.unhandledTags.delete(promise)
    }
    return orderedWarnings(matched)
  }

  cancelTag(tag: number): void {
    if (this.waiting) {
      for (const [r, source] of this.waiting) if (r.tag === tag) this.detach(source, r)
    }
    for (const [root, parked] of [...this.parked]) {
      if (parked.tag !== tag) continue
      const reaction = parked.promise.reactions.find((item) => item.kind === "await" && item.frames[0] === root)
      if (reaction !== undefined) this.detach(parked.promise, reaction)
      this.parked.delete(root)
    }
    if (this.head < this.queue.length) {
      const kept: Array<Job> = []
      for (let i = this.head; i < this.queue.length; i++) {
        const job = this.queue[i]!
        if (job.tag !== tag) kept.push(job)
      }
      this.queue.length = 0
      this.head = 0
      for (const job of kept) this.queue.push(job)
    }
    for (const [promise, owner] of [...this.unhandledTags]) {
      if (owner !== tag) continue
      this.unhandled.delete(promise)
      this.unhandledTags.delete(promise)
    }
  }

  stuckAwait(): AstNode | undefined {
    const results = new Set<Value>()
    for (const parked of this.parked.values()) {
      if (parked.result instanceof PromiseObj) results.add(parked.result)
    }
    const located = [...this.parked.values()].filter((parked) => parked.node !== undefined)
    return (located.find((parked) => !results.has(parked.promise)) ?? located[0])?.node
  }

  diagnostics(): Array<Diagnostic> {
    return orderedWarnings([...this.unhandled])
  }

  private reactInWorld(reaction: Parameters<typeof react>[1], settled: Completion) {
    return inAllocationWorld(reaction.world!, () => react(this.vm.ctx, reaction, settled))
  }

  beginJob(job: Job): void {
    const vm = this.vm
    vm.setActiveTag(job.tag)
    if (job.kind === "cell") {
      vm.depth = 1
      vm.frames.push(job.frame)
      return
    }
    if (job.kind === "thenable-get") {
      const resolving = this.resolving(job.promise)
      const proto = vm.ctx.builtins.Function
      if (job.handlerEnv !== undefined) restoreHandlerEnv(vm, job.handlerEnv)
      vm.pushInternal(
        internalCode("$vmThenableGet"),
        [job.thenable, new Resolver(proto, "", resolving, "resolve"), new Resolver(proto, "", resolving, "reject")],
        undefined,
        Mode.REJECT_ONLY,
        resolving,
      )
      return
    }
    if (job.kind === "thenable") {
      // Adoption creates the resolve and reject functions. They belong to the same
      // world as the function that receives them, even when it performs immediately.
      if (job.handlerEnv !== undefined) restoreHandlerEnv(vm, job.handlerEnv)
      const call = adoptThenable(vm.ctx, job.promise, job.thenable, job.then, job.site)
      if (call === undefined || call.kind !== "thenable") return
      this.enterSettlingCall(
        undefined,
        call.then,
        call.thenable,
        call.functions,
        Mode.REJECT_ONLY,
        call.resolving,
        undefined,
        undefined,
      )
      return
    }

    const reaction = job.reaction
    if (reaction.kind === "await") {
      const frames = reaction.frames
      this.parked.delete(frames[0]!)
      if (reaction.handlerEnv !== undefined) restoreHandlerEnv(vm, reaction.handlerEnv)
      if (frames[0]?.mode === Mode.ABORT_BARRIER) {
        let world = (frames[0].target as AbortBarrierTarget).worldId
        for (const f of frames) if (f.mode === Mode.HANDLE) world = (f.target as HandlerTarget).worldId
        vm.setWorld(world)
      }
      for (const f of frames) {
        if (f.counted) vm.depth++
        vm.frames.push(f)
      }
      vm.countFrames(frames, 1)
      const top = frames[frames.length - 1]!
      if (job.settled.ok) {
        top.regs[top.sp++] = job.settled.value
        return
      }
      top.pc--
      vm.unwind(job.settled.error)
      return
    }

    if (reaction.kind === "asyncFromSync") {
      if (job.settled.ok) {
        reaction.made.resolve(iteratorResult(vm.ctx.builtins.Object, job.settled.value as Value, reaction.done))
        return
      }
      if (
        reaction.done ||
        reaction.close === undefined ||
        job.settled.error instanceof Interruption ||
        reaction.close instanceof Position
      ) {
        reaction.made.reject(job.settled.error)
        return
      }
      vm.pushInternal(
        internalCode("$vmAsyncFromSyncClose"),
        [reaction.close.iterator],
        reaction.site,
        Mode.SETTLE,
        new AsyncFromSyncCloseTarget(reaction.made, job.settled.error),
      )
      return
    }

    // Combinators allocate their result array and member records in the registering branch.
    const call = reaction.world === undefined
      ? react(vm.ctx, reaction, job.settled)
      : this.reactInWorld(reaction, job.settled)
    if (call === undefined) return
    if (call.kind === "handler") {
      if (reaction.kind === "handler" && reaction.handlerEnv !== undefined) {
        restoreHandlerEnv(vm, reaction.handlerEnv)
      }
      this.enterSettlingCall(
        undefined,
        call.handler,
        undefined,
        [call.argument],
        Mode.SETTLE,
        call.derived,
        undefined,
        undefined,
      )
      return
    }
    if (call.kind === "finally") {
      const target = new FinallyTarget(this, call.made, call.site, call.outcome)
      if (reaction.kind === "finally" && reaction.handlerEnv !== undefined) {
        restoreHandlerEnv(vm, reaction.handlerEnv)
      }
      this.enterSettlingCall(
        undefined,
        call.cleanup,
        undefined,
        [],
        Mode.SETTLE,
        target,
        undefined,
        call.site,
      )
    }
  }

  enterSettlingCall(
    callerFrame: Frame | undefined,
    callable: Value,
    thisVal: Value,
    args: Array<Value>,
    mode: FrameMode,
    target: SettlingTarget,
    answer: Value,
    site: AstNode | undefined,
  ): number {
    const vm = this.vm
    while (callable instanceof BoundFn) {
      thisVal = callable.boundThis
      args = [...callable.boundArgs, ...args]
      callable = callable.target
    }

    if (callable instanceof Resolver) {
      try {
        const res = callable.invoke(thisVal, args) as Value
        if (mode === Mode.SETTLE) target.resolve(res)
      } catch (err) {
        target.reject(locate(err, site ?? vm.currentSite()))
      }
      if (answer !== undefined && callerFrame !== undefined) {
        callerFrame.regs[callerFrame.sp++] = answer
      }
      return 0
    }

    if (callable instanceof Fn) {
      const code = callable.code
      if ((code.flags & (CodeFlags.ASYNC | CodeFlags.GENERATOR | CodeFlags.CLASS_CONSTRUCTOR)) === 0) {
        const counted = (code.flags & CodeFlags.INTERNAL) === 0
        if (counted && vm.depth > MAX_CALL_DEPTH) {
          target.reject(rangeError("Maximum call stack size exceeded", site ?? vm.currentSite()))
          if (answer !== undefined && callerFrame !== undefined) {
            callerFrame.regs[callerFrame.sp++] = answer
          }
          return 0
        }
        vm.pushFn(callable, thisVal, args, site ?? callerFrame?.origin, mode, target, answer)
        return 1
      }
    }

    vm.pushInternal(
      internalCode("$vmSettleCall"),
      [callable, thisVal, new Arr(vm.ctx.builtins.Array, args)],
      site ?? callerFrame?.origin,
      mode,
      target,
      answer,
    )
    return 1
  }

  handlePromisePush(
    callerFrame: Frame,
    kindName: string,
    slots: Array<unknown>,
    site: AstNode | undefined,
  ): number | undefined {
    // An executor's result is ignored and only its failure rejects; `Promise.try` settles with its callback's outcome.
    if (kindName === "Promise executor" || kindName === "Promise.try") {
      const made = slots[0] as Resolving
      const mode = kindName === "Promise.try" ? Mode.SETTLE : Mode.REJECT_ONLY
      return this.enterSettlingCall(
        callerFrame,
        slots[1] as Value,
        undefined,
        slots[2] as Array<Value>,
        mode,
        made,
        made.promise,
        site,
      )
    }
    if (kindName === "Promise combinator") {
      const made = slots[0] as Resolving
      this.vm.pushInternal(
        internalCode("$vmCombine"),
        [slots[1], slots[2]],
        site ?? callerFrame.origin,
        Mode.REJECT_ONLY,
        made,
        made.promise,
      )
      return 1
    }
    return undefined
  }
}

export const registerAsyncIntrinsics = (map: Map<string, unknown>, vm: Vm): void => {
  const ctx = vm.ctx
  const builtins = ctx.builtins
  const add = (name: string, fn: (args: Array<Value>) => Value | Invoke) => {
    map.set(name, new VmIntrinsic(name, fn))
  }

  add("$Apply", ([callable, thisVal, args]) => {
    const argItems = args instanceof Arr ? [...args.items] : []
    return new Invoke(callable, thisVal, argItems, vm.currentSite())
  })

  add("$CombineStart", ([nameVal, items]) => {
    const name = nameVal as Combination["name"]
    // Only whether there is a method: `$vmCombine`'s for...of reads it (a getter too) in program code.
    const slot = items instanceof Obj ? lookup(items, IteratorSymbol) : undefined
    const method = slot === undefined || isProgramAccessor(slot) ? slot : peek(items as Obj, IteratorSymbol)
    const isIter = builtinCursor(builtins, items) !== undefined || (method !== undefined && method !== null)
    if (!isIter) {
      throw typeError(`Promise.${name} expects a synchronous iterable, received ${describeValue(items)}.`)
    }
    const top = vm.frames[vm.frames.length - 1]!
    const made = top.target as Resolving
    return new Combination(name, made) as unknown as Value
  })

  add("$CombineAdd", ([combVal, item]) => {
    const c = combVal as unknown as Combination
    const p = vm.scheduler.promiseResolve(item)
    const reaction: Reaction = { kind: "combinator", combination: c, index: c.values.length, called: false }
    c.values.push(undefined)
    c.reasons.push(undefined)
    c.remaining++
    vm.scheduler.then(p, reaction)
    return undefined
  })

  add("$CombineEnd", ([combVal]) => {
    const c = combVal as unknown as Combination
    if (c.name === "race" && c.values.length === 0) {
      throw typeError("Promise.race([]) would never settle; provide at least one promise or value.")
    }
    finishCombination(ctx, c)
    return undefined
  })

  add("$IsThenable", ([val]) => isThenable(val))
}
