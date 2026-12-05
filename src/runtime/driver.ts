import type { Json } from "../data.js"
import {
  DurableFn,
  type EffectHandler,
  type Fn,
  HostDefect,
  HostWork,
  Interrupted,
  type ObservedCall,
  type ObservedSlot,
  promiseControllers,
  type Reported,
  type Settled,
} from "./contract.js"
import type { HostCall } from "../scheduler.js"
import { locate } from "./errors.js"
import { HostFailure, PendingThrow } from "./model.js"
import type { Vm } from "../vm.js"
import { abrupt, type Completion, Interruption, normal } from "./signals.js"

/** What `Driver.run` returns once the run was suspended: its state is saved, and the VM stopped. */
export const SUSPENDED: unique symbol = Symbol("forkscript.suspended")

/** What `Driver.run` returns once `cancel` stopped it (a timeout, or the caller interrupting the run). */
export const CANCELLED: unique symbol = Symbol("forkscript.cancelled")

/**
 * What a `Host.fx` runner (`Driver.onHostEffect`) returns once it gave the VM the run's result to copy out
 * (`Vm.finishFromHostEffect`): the driver runs the VM on until it has.
 */
export const FINISHING: unique symbol = Symbol("forkscript.finishing")

/**
 * Lets the host's event loop run before the next slice: `setImmediate` where there is one (Node, Bun), else a
 * `MessageChannel` message (browsers, where `setTimeout(0)` waits at least 4 ms once nested), else `setTimeout`, else a
 * microtask on timerless hosts.
 */
const yieldToHost = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof setImmediate === "function") return void setImmediate(resolve)
    if (typeof MessageChannel === "function") {
      // A port listening keeps some runtimes alive, so each yield closes its own channel.
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        channel.port1.close()
        resolve()
      }
      channel.port2.postMessage(undefined)
      return
    }
    if (typeof setTimeout === "function") {
      try {
        setTimeout(resolve, 0)
        return
      } catch {}
    }
    void Promise.resolve().then(resolve)
  })

/** For tests: `onPark` is called each time a run has nothing to do but wait on host calls in flight. */
export const parking: { onPark?: () => void } = {}

/**
 * Runs the VM (see `Vm`): the only place program execution meets the host. It calls `vm.run` until the program ends,
 * and does what each stop asks: yields to the event loop for a slice, and starts the host calls the VM queued,
 * reporting each outcome back with `vm.complete`. Calls in flight live only here, by host call id, and never become
 * part of the VM's state.
 *
 * A durable call runs as two parts, `start` then `wait`, so suspending can detach the second and keep the JSON data
 * `start` gave. An idempotent call in flight is detached and aborted on suspend, and the call is saved as queued to run
 * again on resume. The VM can be swapped for a restored one between stops (the round-trip test mode does); an outcome
 * goes to whichever VM is current, by host call id.
 */
export class Driver {
  private readonly pending = new Map<number, Pending>()
  // Durable calls whose `wait` reported its end to an observer's `after`, by call id; `cancel` reports nothing
  // then. Kept here, not in a wrapper, so a rebuilt function sees it too (see `Host.observe` and `Reported`).
  private readonly reported = new Set<number>()
  // The object each durable call's observer saw in `start`, by call id, so its `wait` or `cancel` gives `after` the
  // same one; kept here for the same reason (see `Host.observe` and `ObservedSlot`).
  private readonly observed = new Map<number, ObservedCall>()
  // Calls stopped to suspend or end the run: their outcomes are not reported.
  private readonly detached = new Set<number>()
  private wake: (() => void) | undefined
  private stopping = false
  private stopped: Promise<void> | undefined
  private suspending = false
  private cancelled = false
  // Blocking host work interrupted on its own, which interrupts the execution.
  private interrupted = false
  /** Called at every slice and host stop, before queued calls start: the round-trip test mode swaps the VM. */
  checkpoint: (() => void) | undefined
  /** Called when an unhandled guest `Fx.perform` hits a full `Host.fx((arg, k, call) => ...)` handler. */
  onHostEffect:
    | ((
        stop: {
          readonly opName: string
          readonly arg: unknown
          readonly handler: EffectHandler<unknown>
        },
        signal: AbortSignal,
        key: string,
      ) => Promise<Completion | typeof CANCELLED | typeof FINISHING>)
    | undefined
  private activeHostEffectController: AbortController | undefined
  /**
   * The `Host.fx` handler running now, by op name, and its call's key: its continuation is live host work, so it blocks
   * a suspend.
   */
  private activeHostEffect: { readonly op: string; readonly key: string } | undefined
  /**
   * Durable calls a `Host.fx` continuation took over: it was captured while they were `started`, and its handler
   * then exported it (`k.toBytes()`) or ran it (`k.resume`, `k.throw`, `k.abort`), so their work belongs to it
   * (restored runs of it wait on or cancel them), and ending this run must not cancel that work. Until a handler does
   * one of those, the work stays this run's, and ending the run cancels it.
   */
  private readonly transferred = new Set<number>()

  constructor(
    public vm: Vm,
    /** The run's opaque context, given to every host call. */
    private readonly context: unknown,
  ) {
  }

  /**
   * Runs the VM until the program's body completes, then returns how it ended, `SUSPENDED` once the run was suspended
   * (see `detach`), or `CANCELLED` once cancelled. Host work it started may still be running; `interrupt` stops it.
   * Host work interrupted on its own that reaches the program's body, or blocking host work that is interrupted,
   * rejects with `Interrupted`.
   */
  async run(): Promise<Completion | typeof SUSPENDED | typeof CANCELLED> {
    while (true) {
      if (this.interrupted) throw new Interrupted()
      if (this.suspending) return SUSPENDED
      if (this.cancelled) return CANCELLED
      const stop = this.vm.run()
      if (stop.kind === "slice") {
        this.checkpoint?.()
        await yieldToHost()
        continue
      }
      if (stop.kind === "host") {
        if (stop.calls.length === 0) {
          parking.onPark?.()
          await this.settled()
          continue
        }
        this.checkpoint?.()
        // Suspended now: the calls stay queued, and start on resume.
        if (this.suspending) continue
        for (const handed of stop.calls) this.launch(this.vm.call(handed.id) ?? handed)
        continue
      }
      if (stop.kind === "hostEffect") {
        if (this.onHostEffect === undefined) {
          return abrupt(new HostFailure("ExecutionFailure", `No host effect runner registered for '${stop.opName}'.`))
        }
        // A suspend asked for after the VM stopped here: the run was saved before the perform, so it is not started.
        if (this.suspending) return SUSPENDED
        // The handler's call takes the run's next call id before its continuation is captured, so the continuation's
        // runs count on from it: each call of a `Host.fx` op has a key of its own, and a run resumed from a save made
        // before this perform gives the same call the same key again.
        const key = `${this.vm.hosts.runId}:${this.vm.hosts.nextID++}`
        const controller = new AbortController()
        this.activeHostEffectController = controller
        this.activeHostEffect = { op: stop.opName, key }
        try {
          const outcome = await this.onHostEffect(stop, controller.signal, key)
          if (this.cancelled) return CANCELLED
          if (this.interrupted) throw new Interrupted()
          if (outcome === FINISHING) continue
          return outcome
        } finally {
          if (this.activeHostEffectController === controller) {
            this.activeHostEffectController = undefined
            this.activeHostEffect = undefined
          }
        }
      }
      if (stop.kind === "stuck") {
        return abrupt(
          new PendingThrow(
            "Error",
            "The program is waiting on a promise that can never settle: nothing else is running, so nothing can resolve it. There are no timers or sleep, so don't wait or poll inside a program.",
            stop.node,
          ),
        )
      }
      const outcome = stop.completion
      if (!outcome.ok && outcome.error instanceof Interruption) throw new Interrupted()
      return outcome
    }
  }

  /**
   * The host work that blocks a suspend now: every call in progress except an idempotent call, or a durable call in
   * `started`, and a `Host.fx` handler that is running (it holds the run's continuation). A call queued but not
   * started starts on resume, unless its arguments hold host functions, which can't be saved. The handler's own
   * continuation capture leaves that handler out (`withHostEffect` false).
   */
  blocking(withHostEffect = true): Array<{ readonly key: string; readonly path: string }> {
    const calls = this.vm
      .calls()
      .filter(
        (call) =>
          call.holdsFunctions ||
          (call.status !== "queued" && call.status !== "started" && call.policy !== "idempotent"),
      )
      .map((call) => ({ key: call.key, path: call.label }))
    if (withHostEffect && this.activeHostEffect !== undefined) {
      calls.push({ key: this.activeHostEffect.key, path: `Host.fx ${this.activeHostEffect.op}` })
    }
    return calls
  }

  /**
   * Whether the run holds live host values: a call whose function can't be found again, that waits on its result, or
   * whose arguments hold host functions.
   */
  get holdsHostValues(): boolean {
    return this.vm.calls().some((call) => call.work !== undefined || call.path === undefined || call.holdsFunctions)
  }

  /** Whether no host call is in flight or waiting to start. */
  get idle(): boolean {
    return this.pending.size === 0 && this.vm.calls().length === 0
  }

  /**
   * Stops the run to suspend it, once its state is saved: `run` returns `SUSPENDED` at its next step, and calls in
   * flight are detached, so ending them reports nothing.
   */
  detach(): void {
    this.suspending = true
    for (const id of this.pending.keys()) this.detached.add(id)
    this.wake?.()
  }

  /**
   * Hands durable calls (by id) over to a continuation captured from this run (see `transferred`): their work keeps
   * running when this run ends, and only the continuation's restored runs wait on or cancel it.
   */
  transferDurableCalls(ids: Iterable<number>): void {
    for (const id of ids) this.transferred.add(id)
  }

  /** Stops the run: `run` returns `CANCELLED` at its next step. */
  cancel(): void {
    this.cancelled = true
    this.activeHostEffectController?.abort()
    this.wake?.()
  }

  /**
   * Stops host work still running, aborting each call and waiting for host work that can be waited on; a durable
   * call's work is cancelled unless the run was suspended.
   */
  interrupt(): Promise<void> {
    this.stopping = true
    this.activeHostEffectController?.abort()
    return (this.stopped ??= this.stop())
  }

  private async stop(): Promise<void> {
    while (this.pending.size > 0) {
      const entries = [...this.pending.values()]
      this.pending.clear()
      for (const entry of entries) entry.abort()
      await Promise.all(entries.map((entry) => entry.done))
    }
    // A suspended run's durable work keeps running, to be waited on at resume.
    if (this.suspending) return
    const calls = this.vm.calls()
    for (const call of calls) {
      if (call.status !== "started") continue
      // A continuation captured from this run owns this work now (see `transferred`).
      if (this.transferred.has(call.id)) continue
      call.status = "completed"
      const fn = this.function(call)
      if (!(fn instanceof DurableFn)) continue
      const entry = new Pending()
      await new Promise<void>((resolve) => {
        try {
          settle(fn.cancel(call.data as Json, this.call(call, entry)), entry, this.context, () => resolve())
        } catch {
          resolve()
        }
      })
    }
    // `wait` or `cancel` has run by now, and its `after` with it.
    for (const call of calls) this.ended(call.id)
  }

  /** Starts calls that were queued (including idempotent ones) and waits on durable calls in `started`. */
  resume(): void {
    if (this.suspending) return
    for (const call of this.vm.calls()) {
      if (call.status === "queued") this.launch(call)
      else if (call.status === "started") this.wait(call)
    }
  }

  // Starts host work now; its outcome goes back to the VM: a blocking call's continues the job that made it, a
  // concurrent call's waits in the inbox and settles its promise in a later job, in completion order.
  private launch(call: HostCall): void {
    call.status = "running"
    const work = call.work
    if (work !== undefined) return this.begin(call, () => work)
    const fn = this.function(call)
    if (fn === undefined) {
      return this.begin(call, () => {
        throw new HostFailure("ExecutionFailure", `${call.label} is not available in this runtime.`)
      })
    }
    if (fn instanceof DurableFn) {
      return this.begin(
        call,
        (context) => fn.start(call.args, context),
        (data) => {
          const current = this.vm.call(call.id)
          if (current === undefined) return this.ended(call.id)
          current.status = "started"
          current.data = data as Json
          if (this.stopping || this.detached.has(call.id)) return
          this.wait(current)
        },
      )
    }
    this.begin(call, (context) => fn.run(call.args, context))
  }

  private wait(call: HostCall): void {
    const fn = this.function(call)
    if (!(fn instanceof DurableFn)) return
    this.begin(call, (context) => fn.wait(call.data as Json, context))
  }

  // The call's host function: the one it was made with, or, in a restored run, the one at its path now.
  private function(call: HostCall): Fn<unknown> | DurableFn<unknown> | undefined {
    if (call.fn !== undefined) return call.fn
    if (call.path === undefined) return undefined
    return (call.fn = this.vm.ctx.hosts?.resolve(call.path))
  }

  private call(call: HostCall, entry: Pending): CallContext {
    const reported: Reported = {
      get: () => this.reported.has(call.id),
      set: () => void this.reported.add(call.id),
    }
    const observed: ObservedSlot = {
      get: () => this.observed.get(call.id),
      set: (value) => void this.observed.set(call.id, value),
    }
    return new CallContext(call.key, call.args, () => this.suspending, entry, this.context, reported, observed)
  }

  // A call is over: its observer state is not needed again, and `after` has run by now.
  private ended(id: number): void {
    this.observed.delete(id)
    this.reported.delete(id)
  }

  // Runs `make` now, so host functions run before the VM runs another job, and settles what it gives. A success goes
  // to `next` when given, otherwise to the VM.
  private begin(
    call: HostCall,
    make: (context: CallContext) => unknown,
    next?: (value: unknown) => void,
  ): void {
    const id = call.id
    const entry = new Pending()
    this.pending.set(id, entry)
    const finish = (settled: Settled) => {
      if (this.pending.get(id) === entry) this.pending.delete(id)
      this.report(id, settled, next)
    }
    let result: unknown
    try {
      result = make(this.call(call, entry))
    } catch (error) {
      return finish({ ok: false, error })
    }
    settle(result, entry, this.context, finish)
  }

  private report(id: number, settled: Settled, next: ((value: unknown) => void) | undefined): void {
    if (next !== undefined && settled.ok) return next(settled.value)
    // Stopped to end or suspend the run: nothing is left to settle. `stop` drops the observer state once `cancel`
    // has run; a suspend keeps it, because the call was detached, not ended.
    if (this.stopping || this.detached.has(id)) return
    const call = this.vm.call(id)
    if (call === undefined) return this.ended(id)
    const interrupted = !settled.ok && settled.error instanceof Interrupted
    if (call.blocking && interrupted) {
      // Blocking work interrupted on its own interrupts the execution.
      this.interrupted = true
      this.wake?.()
      return
    }
    this.vm.complete(
      id,
      settled.ok
        ? normal(settled.value)
        : abrupt(
            interrupted
              ? new Interruption()
              : settled.error instanceof HostDefect
                ? locate(settled.error.error, call.site)
                : settled.error,
          ),
    )
    this.wake?.()
    this.ended(id)
  }

  private settled(): Promise<void> {
    if (this.vm.ready || this.suspending || this.cancelled || this.interrupted) return Promise.resolve()
    return new Promise((resolve) => {
      this.wake = () => {
        this.wake = undefined
        resolve()
      }
    })
  }
}

// What a host call gets (see `Call`); its signal is made only when read.
class CallContext {
  constructor(
    readonly key: string,
    readonly args: ReadonlyArray<unknown>,
    readonly suspending: () => boolean,
    private readonly entry: Pending,
    readonly context: unknown,
    readonly reported: Reported,
    readonly observed: ObservedSlot,
  ) {}
  get signal(): AbortSignal {
    return this.entry.signal
  }
}

// One call in flight: its abort controller, made when the call first reads its signal, and, for `HostWork`, how to
// stop it and when it ends, which stopping the run waits for.
class Pending {
  controller: AbortController | undefined
  // The controller of a call the VM made itself, whose Promise this entry settles.
  made: (() => AbortController | undefined) | undefined
  stop: (() => void) | void = undefined
  done: Promise<void> | undefined
  get signal(): AbortSignal {
    return (this.controller ??= new AbortController()).signal
  }
  abort(): void {
    this.controller?.abort()
    this.made?.()?.abort()
    this.stop?.()
  }
}

// Settles what a host function returned: `HostWork` starts, a Promise settles, and anything else is its value.
const settle = (result: unknown, entry: Pending, context: unknown, finish: (settled: Settled) => void): void => {
  if (result instanceof HostWork) {
    let ended = false
    let resolve: (() => void) | undefined
    entry.stop = result.start(context, (settled) => {
      ended = true
      resolve?.()
      finish(settled)
    })
    if (!ended) entry.done = new Promise<void>((done) => (resolve = done))
    return
  }
  if (result instanceof Promise) {
    entry.made = promiseControllers.get(result)
    result.then(
      (value) => finish({ ok: true, value }),
      (error) => finish({ ok: false, error }),
    )
    return
  }
  finish({ ok: true, value: result })
}
