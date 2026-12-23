import type { PendingWork } from "./continuation-work.js"
import { ContinuationAbort, HandlerEnv, type HandlerSpec, HandlerTarget, restoreHandlerEnv } from "./effects.js"
import { internalCode } from "./prelude/internal.js"
import { type Callable, GeneratorObj, PromiseObj, type Value } from "./runtime/objects.js"
import { capability } from "./runtime/promises.js"
import { Interruption } from "./runtime/signals.js"
import { Resolving, type Reaction } from "./scheduler.js"
import { Frame, Mode, type Vm } from "./vm.js"

// Steps are data so a cleanup can suspend, perform or be saved. Keep callers off the stack:
// returning from a finally or dropping an inner continuation must not continue an aborted call.
type Step = [Frame | Callable, HandlerEnv | undefined]

export class AbortBarrierTarget {
  spec: HandlerSpec | undefined
  done?: Resolving
  constructor(
    readonly parentWorldId: number,
    readonly worldId: number,
    readonly steps: Step[],
    readonly reason: Value,
    readonly asyncRoot: boolean,
  ) {}
}

/** Walk the performing job's outgoing promise edges before the other pending jobs. A diamond
 * (two waiters joining in Promise.all, for instance) must unwind each suspended frame once. */
export const abortSteps = (frames: Frame[], work: PendingWork | undefined, worldId: number): Step[] => {
  const steps: Step[] = []
  const stack = (frames: Frame[], env?: HandlerEnv) => {
    const active: Step[] = []
    for (const frame of frames) {
      if (frame.mode === Mode.HANDLE) {
        const t = frame.target as HandlerTarget
        env = new HandlerEnv(t.spec, t.worldId, env, undefined, t.savedDelimited)
      } else if (frame.code.cleanups.length || frame.mode === Mode.GENERATOR) {
        active.push([frame, env])
      }
    }
    while (active.length) steps.push(active.pop()!)
  }
  stack(frames)
  if (!work) return steps.reverse()

  const edges = new Map<PromiseObj, Reaction[]>()
  const jobs: Reaction[] = []
  const link = (source: PromiseObj, reaction: Reaction) => {
    const list = edges.get(source)
    if (list) list.push(reaction)
    else edges.set(source, [reaction])
  }
  for (const [source, r] of work.waiting) {
    link(source, r)
    jobs.push(r)
  }
  for (const [, job] of work.ready) {
    if (job.kind === "reaction") jobs.push(job.reaction)
    else if (job.kind === "thenable" && job.thenable instanceof PromiseObj) {
      // An adoption job has not yet installed its settle reaction.
      const list = edges.get(job.promise)
      if (list && job.promise !== job.thenable) for (const r of list) link(job.thenable, r)
    }
  }
  const result = (frame: Frame): PromiseObj | undefined => {
    const target = frame.target
    if (target instanceof Resolving) return target.promise
    if (target instanceof GeneratorObj) return (frame.pending?.[0] ?? target.queue[0])?.resolving.promise
    if (target instanceof HandlerTarget) return target.asyncSettling?.promise
    if (target && typeof target === "object" && "made" in target && target.made instanceof Resolving) return target.made.promise
    return undefined
  }
  const visited = new Set<Reaction>()
  const todo: Reaction[] = []
  const follow = (promise?: PromiseObj) => {
    if (!promise) return
    const next = edges.get(promise)
    if (!next) return
    edges.delete(promise)
    for (let i = next.length - 1; i >= 0; i--) todo.push(next[i]!)
  }
  for (const frame of frames) follow(result(frame))

  // The currently parked wait is what can be ordered across independent jobs. A task may
  // already have completed earlier waits. Its latest registration survives copies and saves.
  jobs.sort((a, b) => (b.order ?? 0) - (a.order ?? 0))
  while (jobs.length || todo.length) {
    const r = (todo.pop() ?? jobs.pop())!
    if (visited.has(r)) continue
    visited.add(r)
    switch (r.kind) {
      case "await":
        // As on rejected await, handler lookup uses the await instruction itself.
        r.frames[r.frames.length - 1]!.pc--
        stack(r.frames, innerHandlers(r.handlerEnv, worldId))
        follow(result(r.frames[0]!))
        break
      case "finally":
        steps.push([r.cleanup, innerHandlers(r.handlerEnv, worldId)])
        follow(r.target.promise)
        break
      case "handler": follow(r.derived.promise); break
      case "combinator": follow(r.combination.made.promise); break
      case "settle":
      case "finallyCleaned":
      case "finallyOutcome": follow(r.target.promise); break
      case "asyncFromSync": follow(r.made.promise); break
      case "awaitReturn": follow((r.pending[0] ?? r.generator.queue[0])?.resolving.promise); break
    }
  }
  return steps.reverse()
}

// The abort runs under the caller of k.abort. Only handlers strictly inside the abandoned
// boundary are reinstalled around an individual cleanup.
const innerHandlers = (env: HandlerEnv | undefined, worldId: number): HandlerEnv | undefined => {
  const inner: HandlerEnv[] = []
  let cur = env
  while (cur && cur.worldId !== worldId) {
    inner.push(cur)
    cur = cur.parent
  }
  if (!cur) return undefined
  let result: HandlerEnv | undefined
  for (let i = inner.length - 1; i >= 0; i--) {
    const t = inner[i]!
    result = new HandlerEnv(t.spec, t.worldId, result, undefined, t.savedDelimited)
  }
  return result
}

export const abortNext = (vm: Vm, driver: Frame): number => {
  const barrier = driver.target as AbortBarrierTarget
  const [step, env] = barrier.steps.pop()!
  if (env) restoreHandlerEnv(vm, env, true)
  if (!(step instanceof Frame)) {
    vm.pushInternal(internalCode("$vmHandleMarker"), [step], driver.origin, Mode.CALLER)
    return 1
  }
  const signal = new ContinuationAbort(
    barrier.reason, step.pc, step.target instanceof GeneratorObj ? step.target : undefined,
  )
  step.target = signal
  step.mode = Mode.ABORT_STEP
  step.answer = undefined
  step.pending = undefined
  if (step.counted) vm.depth++
  vm.frames.push(step)
  vm.unwind(signal)
  return 1
}

/** A break or continue leaving the cleanup must keep unwinding. Only jumps
 * within it (including a loop in the finally itself) can continue normally. */
export const checkCleanupJump = (frame: Frame, pc: number, destination: number): void => {
  const signal = frame.target as ContinuationAbort
  const { finallies, finallyOffsets } = frame.code
  for (const offset of finallyOffsets) {
    const end = finallies[offset + 4]!
    if (pc >= end || frame.regs[finallies[offset + 1]!] !== signal) continue
    if (destination < signal.start || destination >= end) throw signal
  }
}

// A cleanup performed to an inner handler. Resuming that effect can run this
// step on its own stack, even after the original abort driver has returned.
export const suspendAbortStep = (vm: Vm, frame: Frame): Resolving => {
  const signal = frame.target as ContinuationAbort
  if (signal.done) return signal.done
  const done = signal.done = capability(vm.ctx, frame.origin)
  frame.answer = done.promise
  return done
}

export const finishAbortStep = (vm: Vm, frame: Frame, error?: unknown): boolean => {
  const { generator, done } = frame.target as ContinuationAbort
  if (generator) {
    generator.frame = undefined
    generator.state = "completed"
    generator.queue.length = 0
  }
  const failed = error !== undefined && !(error instanceof ContinuationAbort)
  if (done) {
    if (failed) done.reject(error)
    else done.resolve(undefined)
    vm.deliverAnswer(frame)
    vm.release(frame)
    return true
  }
  vm.release(frame)
  if (failed) return false
  const caller = vm.frames[vm.frames.length - 1]!
  caller.regs[caller.sp++] = undefined
  caller.pc++
  return true
}

/** The first suspension hands a promise to the caller. Later waits keep the same driver
 * and completion, including waits in a different finally or a promise cleanup callback. */
export const suspendAbort = (vm: Vm, driver: Frame): Resolving => {
  const barrier = driver.target as AbortBarrierTarget
  vm.setWorld(barrier.parentWorldId)
  if (!barrier.done) {
    barrier.done = capability(vm.ctx, driver.origin)
    driver.answer = barrier.done.promise
  }
  return barrier.done
}

export const finishAbort = (vm: Vm, driver: Frame, error?: unknown): boolean => {
  const barrier = driver.target as AbortBarrierTarget
  vm.setWorld(barrier.parentWorldId)
  const site = driver.origin
  vm.abortDepth--
  if (error instanceof Interruption) {
    vm.release(driver)
    return false
  }
  if (barrier.done) {
    if (error !== undefined) barrier.done.reject(error)
    else barrier.done.resolve(undefined)
    // Resumed after a wait, the driver is the root of a shot which still owes its answer.
    vm.deliverAnswer(driver)
    vm.release(driver)
    return true
  }
  vm.release(driver)
  // As before, failures of interrupted async jobs reject a promise, even if thrown
  // before the first await. Synchronous failures throw at the abort call.
  if (error !== undefined && !barrier.asyncRoot) return false
  const failure = error === undefined ? undefined : capability(vm.ctx, site)
  failure?.reject(error)
  const caller = vm.frames[vm.frames.length - 1]!
  caller.regs[caller.sp++] = failure?.promise
  caller.pc++
  return true
}
