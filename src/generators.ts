import { type AstNode, type GeneratorRequestKind, Throw, typeError } from "./runtime/model.js"
import {
  type Cursor,
  type CustomIterator,
  type GeneratorEntry,
  GeneratorObj,
  get,
  iteratorResult,
  Obj,
  Opaque,
  Position,
  PromiseObj,
  type Value,
} from "./runtime/objects.js"
import { requireIteratorMethod, requireIteratorObject } from "./runtime/operations.js"
import { capability } from "./runtime/promises.js"
import { abrupt, type Completion, type GeneratorRequest, Interruption, normal, Resume } from "./runtime/signals.js"
import type { Reaction, Resolving } from "./scheduler.js"
import { internalCode, VmIntrinsic } from "./prelude/internal.js"
import { CodeFlags, Op } from "./opcodes.js"
import { suspendAbort, suspendAbortStep } from "./abort.js"
import { captureHandlerEnv } from "./effects.js"
import { CustomIter, type Frame, Mode, REDO, REDO_ENTERED, type Vm } from "./vm.js"

/**
 * CreateAsyncFromSyncIterator's object: an async iterator over a synchronous one, for `for await` and an async
 * generator's `yield*`. Its methods are the `%AsyncFromSyncIterator%` intrinsics, so it is plain data.
 */
export class AsyncFromSyncIterator extends Opaque {
  override readonly tag = "AsyncFromSyncIterator"
  constructor(
    proto: Obj,
    /** The synchronous iterator it drives. */
    readonly sync: Cursor,
    /** Where it was made, so a failure that rejects one of its promises is located there. */
    readonly site: AstNode,
  ) {
    super(proto)
  }
  override get describe() {
    return "an iterator"
  }
}

const result = (vm: Vm, value: Value, done: boolean) => iteratorResult(vm.ctx.builtins.Object, value, done)

// A request reaches a resumed body as a number on its stack (see `RESUME`): its index here.
const REQUEST_KINDS: ReadonlyArray<GeneratorRequestKind> = ["next", "throw", "return"]

const NO_THROW_METHOD = "The delegated iterator does not provide a throw() method."

// Hands a resumed body its request: the value, then the kind's number.
const pushRequest = (frame: Frame, request: GeneratorRequest) => {
  frame.regs[frame.sp++] = request.value
  frame.regs[frame.sp++] = request.kind === "next" ? 0 : request.kind === "throw" ? 1 : 2
}

// Takes the generator's body off the job stack, to continue after the instruction at `pc`.
const suspend = (vm: Vm, generator: GeneratorObj, frame: Frame, pc: number, sp: number) => {
  generator.frame = frame
  frame.pc = pc + 1
  frame.sp = sp
  vm.frames.pop()
  if (frame.counted) vm.depth--
}

// A synchronous generator's step answers the caller now on the stack: a `for...of` waiting at `ITER_STEP` takes the
// value or leaves the loop; any other caller receives an iterator result.
const answerCallerWide = (
  caller: Frame,
  code: Int32Array,
  pc: number,
  prevW: number,
  w: number,
  value: Value,
  done: boolean,
) => {
  if (done) {
    caller.pc = ((prevW >>> 16) << 16) | (w >>> 16)
    return
  }
  const prev2W = pc > 1 ? code[pc - 2]! : 0
  const slot =
    (prev2W & 0xff) === Op.EXTRA
      ? ((prev2W >>> 16) << 16) | (prevW & 0xff00) | ((w >>> 8) & 0xff)
      : (prevW & 0xff00) | ((w >>> 8) & 0xff)
  ;(caller.regs[slot] as CustomIter).done = false
  caller.regs[caller.sp++] = value
  caller.pc = pc + ((code[pc + 1]! & 0xff) === Op.EXTRA ? 3 : 2)
}

const answerCaller = (vm: Vm, value: Value, done: boolean) => {
  const caller = vm.frames[vm.frames.length - 1]!
  const pc = caller.pc
  const code = caller.code.code
  const w = code[pc]!
  if ((w & 0xff) !== Op.ITER_STEP) {
    caller.regs[caller.sp++] = result(vm, value, done)
    caller.pc = pc + 1
    return
  }
  const prevW = pc > 0 ? code[pc - 1]! : 0
  if ((prevW & 0xff) === Op.EXTRA) return answerCallerWide(caller, code, pc, prevW, w, value, done)
  if (done) {
    caller.pc = w >>> 16
    return
  }
  ;(caller.regs[(w >>> 8) & 0xff] as CustomIter).done = false
  caller.regs[caller.sp++] = value
  caller.pc = pc + 2
}

/** Generator.prototype.next/return/throw: the body runs on the caller's job stack until it yields, returns, or throws. */
export const generatorStep = (
  vm: Vm,
  generator: GeneratorObj,
  kind: GeneratorRequestKind,
  value: Value,
): Value | Resume => {
  if (generator.state === "executing") {
    throw typeError(
      generator.proto === vm.ctx.builtins.IteratorHelper
        ? "Iterator helper is already running."
        : "Generator is already running.",
    )
  }
  if (generator.state === "suspendedStart" && kind !== "next") generator.state = "completed"
  if (generator.state === "completed") {
    if (kind === "throw") throw new Throw(value)
    return result(vm, kind === "return" ? value : undefined, true)
  }
  generator.state = "executing"
  return new Resume(generator, { kind, value })
}

/**
 * AsyncGenerator.prototype.next/return/throw: queue the request with its promise, and run the body now if it is
 * waiting for one. A request that arrives while the body runs is answered when the body reaches it.
 */
export const generatorRequest = (
  vm: Vm,
  thisValue: Value,
  kind: GeneratorRequestKind,
  value: Value,
): Value | Resume => {
  const resolving = vm.scheduler.resolving(vm.scheduler.newPromise())
  const promise = resolving.promise
  if (!(thisValue instanceof GeneratorObj) || !thisValue.asynchronous) {
    resolving.reject(typeError(`AsyncGenerator.prototype.${kind} called on incompatible receiver.`))
    return promise
  }
  const generator = thisValue
  const state = generator.state
  if (kind === "next" && state === "completed") {
    resolving.resolve(result(vm, undefined, true))
    return promise
  }
  if (kind === "throw") {
    if (state === "suspendedStart") generator.state = "completed"
    if (generator.state === "completed") {
      resolving.reject(new Throw(value))
      return promise
    }
  }
  const queued = { kind, value }
  if (vm.activeWorld !== 0 && generator.queue.length > 0) {
    // A request queued behind a run in a sibling shot is answered by that
    // run. Keep the promise shared until a capture includes both the producer
    // and this caller. The head may itself have been copied into our shot.
    let producer = generator.queue[0]!.resolving.current().promise.world
    // Parents are allocated before their children. Walk the newer side up
    // to the first common ancestor, or the root for unrelated handlers.
    while (promise.world !== producer) {
      const newer = Math.max(promise.world, producer)
      const parent = vm.worldParents.get(newer) ?? 0
      if (!(parent < newer)) throw typeError("Invalid generator request ancestry.")
      if (newer === producer) producer = parent
      else promise.world = parent
    }
  }
  generator.queue.push({ id: {}, request: queued, resolving })
  if (kind === "return" && (state === "suspendedStart" || state === "completed")) {
    generator.state = "awaiting-return"
    awaitReturn(vm, generator, undefined)
    return promise
  }
  if (state !== "suspendedStart" && state !== "suspendedYield") return promise
  generator.state = "executing"
  return new Resume(generator, queued)
}

/** The request a run answers next: its own first (a shot's, see `Frame.pending`), else the generator's oldest. */
export const nextRequest = (generator: GeneratorObj, pending: Array<GeneratorEntry> | undefined) =>
  pending !== undefined && pending.length > 0 ? pending[0] : generator.queue[0]

// AsyncGeneratorCompleteStep: answer the request in progress (see `nextRequest`), taking it off the generator's queue
// if it is still the oldest there. Shots that share the generator each answer their own copy, settling their own
// promise. Only the shot that removes the head can service the next live request.
const completeStep = (
  vm: Vm,
  generator: GeneratorObj,
  pending: Array<GeneratorEntry> | undefined,
  completion: Completion,
  done: boolean,
) => {
  const entry = pending !== undefined && pending.length > 0 ? pending.shift()! : generator.queue[0]!
  const head = generator.queue[0]
  const ownsQueue = head === undefined || head.id === entry.id
  if (head && ownsQueue) generator.queue.shift()
  if (completion.ok) entry.resolving.resolve(result(vm, completion.value as Value, done))
  else entry.resolving.reject(completion.error)
  return ownsQueue
}

// AsyncGeneratorDrainQueue: once the body has ended, answer the remaining requests in order.
const drainQueue = (vm: Vm, generator: GeneratorObj, pending: Array<GeneratorEntry> | undefined, ownsQueue: boolean) => {
  if (ownsQueue) generator.state = "draining"
  while (ownsQueue || pending?.length) {
    const next = nextRequest(generator, pending)
    if (next === undefined) {
      generator.state = "completed"
      return
    }
    if (next.request.kind === "return") {
      if (ownsQueue) generator.state = "awaiting-return"
      return awaitReturn(vm, generator, pending)
    }
    ownsQueue = completeStep(
      vm,
      generator,
      pending,
      next.request.kind === "throw" ? abrupt(new Throw(next.request.value)) : normal(undefined),
      true,
    )
  }
}

// AsyncGeneratorAwaitReturn: a `return(value)` on an ended or unstarted generator settles once `value` does. The
// reaction carries the run's own requests, so a shot's copy of it settles the shot's promises.
const awaitReturn = (vm: Vm, generator: GeneratorObj, pending: Array<GeneratorEntry> | undefined) => {
  const own = pending ?? []
  try {
    vm.scheduler.then(vm.scheduler.promiseResolve(nextRequest(generator, own)!.request.value), {
      kind: "awaitReturn",
      generator,
      pending: own,
    })
  } catch (error) {
    finishAwaitReturn(vm, generator, own, abrupt(error))
  }
}

/** The `awaitReturn` reaction: answers the `return` request with how its value settled, then drains the queue. */
export const finishAwaitReturn = (
  vm: Vm,
  generator: GeneratorObj,
  pending: Array<GeneratorEntry>,
  completion: Completion,
) => {
  const ownsQueue = completeStep(vm, generator, pending, completion, true)
  drainQueue(vm, generator, pending, ownsQueue)
}

export const execGeneratorStart = (vm: Vm, frame: Frame, pc: number, sp: number): void => {
  const fn = frame.fn!
  const isAsync = (frame.code.flags & CodeFlags.ASYNC) !== 0
  const proto = get(fn, "prototype")
  const builtins = vm.ctx.builtins
  const gen = new GeneratorObj(
    proto instanceof Obj ? proto : isAsync ? builtins.AsyncGenerator : builtins.Generator,
    isAsync,
  )
  gen.state = "suspendedStart"
  frame.mode = Mode.GENERATOR
  frame.target = gen
  suspend(vm, gen, frame, pc, sp)
  const caller = vm.frames[vm.frames.length - 1]!
  caller.regs[caller.sp++] = gen
  caller.pc++
}

export const execYield = (vm: Vm, frame: Frame, pc: number, sp: number): boolean => {
  const v = frame.regs[--sp] as Value
  if (frame.mode === Mode.ABORT_STEP) {
    // A yield in a cleanup has no consumer. Drive it through to its end.
    frame.pc = pc + 1
    frame.sp = sp
    pushRequest(frame, { kind: "next", value: undefined })
    return false
  }
  const gen = frame.target as GeneratorObj
  if (!gen.asynchronous) {
    gen.state = "suspendedYield"
    suspend(vm, gen, frame, pc, sp)
    answerCaller(vm, v, false)
    return true
  }
  const ownsQueue = completeStep(vm, gen, frame.pending, normal(v), false)
  if (!ownsQueue && !frame.pending?.length) {
    // A sibling is already running the generator for a later request.
    // This copy has answered its own callers and must leave that run alone.
    vm.frames.pop()
    vm.deliverAnswer(frame)
    vm.release(frame)
    return true
  }
  const next = nextRequest(gen, frame.pending)
  if (next !== undefined) {
    frame.sp = sp
    frame.pc = pc + 1
    pushRequest(frame, next.request)
    return false
  }
  frame.pending = undefined
  gen.state = "suspendedYield"
  suspend(vm, gen, frame, pc, sp)
  vm.deliverAnswer(frame)
  return true
}

export const execResume = (frame: Frame, bx: number, pc: number, sp: number): number => {
  const kind = frame.regs[--sp] as number
  if (kind === 0) {
    frame.sp = sp
    return bx
  }
  if (kind === 1) {
    const errVal = frame.regs[--sp] as Value
    frame.pc = pc
    frame.sp = sp
    throw new Throw(errVal)
  }
  frame.sp = sp
  return pc + 1
}

const synchronous = (frame: Frame): boolean =>
  frame.mode === Mode.CALLER ||
  frame.mode === Mode.REDO ||
  frame.mode === Mode.CONSTRUCT ||
  (frame.mode === Mode.GENERATOR && !(frame.target as GeneratorObj).asynchronous)

export const execAwait = (vm: Vm, frame: Frame, a: number, pc: number, sp: number): void => {
  const v = frame.regs[--sp] as Value
  frame.pc = pc
  frame.sp = sp
  const promise = vm.scheduler.promiseResolve(vm.activeWorld !== 0 && v instanceof PromiseObj ? vm.scheduler.bound(v) : v)
  const site = a === 1 ? undefined : frame.code.siteAt(pc)
  frame.pc = pc + 1
  let bIdx = vm.frames.length - 1
  // Only `$vmHostWait` awaits under synchronous code (a host call waiting on its arguments): a getter an iterator op
  // runs (`Mode.REDO`) and a synchronous generator's body run inside their caller's job, so the await parks it all.
  while (bIdx > 0 && synchronous(vm.frames[bIdx]!)) bIdx--
  // A finally that suspends takes the cleanup loop and its inner markers with it.
  // Never hand the abandoned async call's old promise to its original caller.
  if (vm.frames[bIdx]!.mode === Mode.ABORT_STEP) {
    let driver = bIdx - 1
    while (driver >= 0 && vm.frames[driver]!.mode === Mode.HANDLE) driver--
    if (driver >= 0 && vm.frames[driver]!.mode === Mode.ABORT_BARRIER) bIdx = driver
  }
  // Most awaits park just the current activation. Avoid shifting the stack
  // and walking the suspended frames a second time for handler accounting.
  const cut = bIdx === vm.frames.length - 1 ? [vm.frames.pop()!] : vm.frames.splice(bIdx)
  for (const f of cut) {
    if (f.counted) vm.depth--
    vm.countFrame(f, -1)
  }
  const root = cut[0]!
  const resolving =
    root.mode === Mode.ASYNC || root.mode === Mode.REJECT_ONLY
      ? (root.target as Resolving)
      : root.mode === Mode.GENERATOR
        ? nextRequest(root.target as GeneratorObj, root.pending)?.resolving
        : root.mode === Mode.ABORT_BARRIER ? suspendAbort(vm, root)
        : root.mode === Mode.ABORT_STEP ? suspendAbortStep(vm, root)
        : undefined
  const result = resolving?.promise
  const handlerEnv = captureHandlerEnv(vm, vm.frames.length)
  vm.deliverAnswer(root)
  vm.scheduler.park(cut, promise, site, result, handlerEnv)
}

export const execYstar = (vm: Vm, frame: Frame, itSlot: number, bx: number, pc: number, sp: number): number => {
  const kind = frame.regs[sp - 1] as number
  const recv = frame.regs[sp - 2] as Value
  const rec = frame.regs[itSlot] as CustomIter
  const site = frame.code.siteAt(pc) ?? frame.origin
  if (kind === 0) {
    frame.regs[sp - 2] = rec.iterator
    frame.regs[sp - 1] = rec.next
    frame.regs[sp] = recv
    frame.sp = sp + 1
    return bx
  }
  const methodName = REQUEST_KINDS[kind]!
  const method = vm.redoRead(frame, rec.iterator, methodName, rec.iterator, pc, sp, [])
  if (method === REDO) return REDO_ENTERED
  if (method === undefined || method === null) {
    frame.sp = sp - 1
    return pc + 1
  }
  const callable = requireIteratorMethod(method, `Iterator ${methodName}`, site)
  frame.regs[sp - 2] = rec.iterator
  frame.regs[sp - 1] = callable
  frame.regs[sp] = recv
  frame.sp = sp + 1
  return bx
}

export const execYstarResult = (vm: Vm, frame: Frame, kindSlot: number, bx: number, pc: number, sp: number): number => {
  const res = frame.regs[sp - 1] as Value
  const kind = frame.regs[kindSlot] as number
  const site = frame.code.siteAt(pc) ?? frame.origin
  const obj = requireIteratorObject(res, `Iterator ${REQUEST_KINDS[kind]}() result`, site)
  const reads: Array<Value> = []
  const done = vm.redoRead(frame, obj, "done", obj, pc, sp, reads)
  if (done === REDO) return REDO_ENTERED
  const value = vm.redoRead(frame, obj, "value", obj, pc, sp, reads)
  if (value === REDO) return REDO_ENTERED
  frame.regs[sp - 1] = value
  return done ? bx : pc + 1
}

/** Puts a suspended generator's body back on the job stack, handing it `request` unless it has not started yet. */
export const resumeVmGenerator = (vm: Vm, gen: GeneratorObj, request: GeneratorRequest): void => {
  const f = gen.frame!
  gen.frame = undefined
  if (gen.asynchronous) f.answer = gen.queue[0]!.resolving.promise
  if ((f.code.code[f.pc - 1]! & 0xff) !== Op.GENERATOR_START) pushRequest(f, request)
  if (f.counted) vm.depth++
  vm.frames.push(f)
}

export const completeGeneratorReturn = (vm: Vm, frame: Frame, v: Value): void => {
  const gen = frame.target as GeneratorObj
  vm.frames.pop()
  gen.frame = undefined
  if (!gen.asynchronous) {
    gen.state = "completed"
    vm.release(frame)
    answerCaller(vm, v, true)
    return
  }
  const pending = frame.pending
  vm.deliverAnswer(frame)
  vm.release(frame)
  const ownsQueue = completeStep(vm, gen, pending, normal(v), true)
  drainQueue(vm, gen, pending, ownsQueue)
}

export const unwindGenerator = (vm: Vm, frame: Frame, error: unknown): boolean => {
  const gen = frame.target as GeneratorObj
  gen.frame = undefined
  if (!gen.asynchronous) {
    gen.state = "completed"
    vm.release(frame)
    return false
  }
  const pending = frame.pending
  vm.deliverAnswer(frame)
  vm.release(frame)
  const ownsQueue = completeStep(vm, gen, pending, abrupt(error), true)
  drainQueue(vm, gen, pending, ownsQueue)
  return true
}

const settleAdapterStep = (
  vm: Vm,
  adapter: AsyncFromSyncIterator,
  value: Value,
  done: boolean,
  closeOnRejection: boolean,
  made: Resolving,
): void => {
  const reaction: Reaction = {
    kind: "asyncFromSync",
    made,
    done,
    close: closeOnRejection ? adapter.sync : undefined,
    site: adapter.site,
  }
  let wrapper: PromiseObj
  try {
    wrapper = vm.scheduler.promiseResolve(value)
  } catch (error) {
    if (!done && closeOnRejection && adapter.sync !== undefined && !(error instanceof Interruption)) {
      vm.scheduler.enqueue({ kind: "reaction", reaction, settled: abrupt(error) })
    } else {
      made.reject(error)
    }
    return
  }
  vm.scheduler.then(wrapper, reaction)
}

export const handleAdapterPush = (vm: Vm, callerFrame: Frame, slots: Array<unknown>): number => {
  const adapter = slots[0] as AsyncFromSyncIterator
  const kind = slots[1] as GeneratorRequestKind
  const args = slots[2] as Array<Value>
  const site = adapter.site
  const made = capability(vm.ctx, site)
  const sync = adapter.sync
  if (sync instanceof Position) {
    if (kind === "next") {
      const value = sync.next()
      settleAdapterStep(vm, adapter, value, sync.done, true, made)
    } else if (kind === "return") made.resolve(result(vm, args[0], true))
    else made.reject(typeError(NO_THROW_METHOD, site))
    callerFrame.regs[callerFrame.sp++] = made.promise
    return 0
  }
  vm.pushInternal(
    internalCode("$vmAsyncFromSync"),
    [adapter, kind, args.length > 0, args[0]],
    site,
    Mode.REJECT_ONLY,
    made,
    made.promise,
  )
  return 1
}

export const registerGeneratorIntrinsics = (map: Map<string, unknown>, vm: Vm): void => {
  const ctx = vm.ctx
  const builtins = ctx.builtins
  const add = (name: string, fn: (args: Array<Value>) => Value) => {
    map.set(name, new VmIntrinsic(name, fn))
  }
  // The `$vmAsyncFromSync` frame running now settles this.
  const made = () => vm.frames[vm.frames.length - 1]!.target as Resolving

  add("$AfsRequireObj", ([syncVal]) => requireIteratorObject(syncVal, "Iterator method result", vm.currentSite()))

  add("$WrapAsyncFromSync", ([obj, nextVal]) => {
    const site = vm.currentSite()
    const next = requireIteratorMethod(nextVal, "Iterator next", site)
    return new AsyncFromSyncIterator(
      builtins.AsyncFromSyncIterator,
      { iterator: obj as Obj, next, asynchronous: false },
      site!,
    )
  })

  add("$AfsGetIter", ([adapter]) => ((adapter as AsyncFromSyncIterator).sync as CustomIterator).iterator)

  add("$AfsGetNext", ([adapter]) => ((adapter as AsyncFromSyncIterator).sync as CustomIterator).next)

  // An iterator method the prelude read: undefined when absent, else it must be a function.
  add("$AfsMethod", ([adapter, method, kind]) => {
    const site = (adapter as AsyncFromSyncIterator).site
    if (method === undefined || method === null) return undefined
    return requireIteratorMethod(method, `Iterator ${kind as string}`, site)
  })

  add("$AfsCheckObj", ([adapter, res, kind]) =>
    requireIteratorObject(res, `Iterator ${kind as string}() result`, (adapter as AsyncFromSyncIterator).site),
  )

  add("$AfsResolveDone", ([value]) => {
    made().resolve(result(vm, value, true))
    return undefined
  })

  add("$AfsRejectNoThrow", ([adapter]) => {
    made().reject(typeError(NO_THROW_METHOD, (adapter as AsyncFromSyncIterator).site))
    return undefined
  })

  add("$AfsSettle", ([adapter, value, done, close]) => {
    settleAdapterStep(vm, adapter as AsyncFromSyncIterator, value, Boolean(done), Boolean(close), made())
    return undefined
  })
}
