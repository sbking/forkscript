import type { Json } from "./data.js"
import type { DurableFn, EffectHandler, Fn } from "./runtime/contract.js"
import type { HostTarget } from "./host.js"
import { locate } from "./runtime/errors.js"
import type { UnloadedCell } from "./opcodes.js"
import type { AstNode } from "./runtime/model.js"
import type { Callable, Cursor, GeneratorEntry, GeneratorObj, Obj, PromiseObj, Value } from "./runtime/objects.js"
import type { Completion } from "./runtime/signals.js"
import type { Frame } from "./vm.js"
import type { DelimitedSchedulerObj, HandlerEnv } from "./effects.js"

// The scheduler's records: jobs, reactions, resolvers, and host calls. All of them are data the VM keeps, so a run's
// queue and the work it waits on can be read (and saved) between `run()`s.

/** What the member reactions of one `Promise.all`/`allSettled`/`race`/`any` share. */
export class Combination {
  readonly values: Array<Value> = []
  readonly reasons: Array<Value> = []
  /** Members still to settle, plus one until iteration ends. */
  remaining = 1
  constructor(
    readonly name: "all" | "allSettled" | "race" | "any",
    readonly made: Resolving,
  ) {}
}

/**
 * A settled promise's reaction, as data. It runs as a job (see `react` in promises.ts) and either finishes at once or
 * starts a frame that calls program code. The kinds:
 * - `await`: resume the frames parked on the promise, cut off the job stack at an `await`.
 * - `settle`: pass the outcome on to `target`.
 * - `handler`: `then`/`catch` handlers; the handler's result settles `derived`.
 * - `combinator`: one member of a `Promise` combinator.
 * - `finally`, `finallyCleaned`, `finallyOutcome`: the steps of `Promise.prototype.finally` with a cleanup.
 * - `awaitReturn`: an async generator's `return(value)` once `value` settles. A shot of a continuation that shares the
 *   generator (`isolate: false`) carries its own copies of the requests pending when it was captured (`pending`).
 * - `asyncFromSync`: an async-from-sync iterator method's result value settled: answer `made` with it, closing the
 *   synchronous iterator `close` first on a rejection when one is given.
 */
export type Reaction = ReactionBody & {
  /** Registration, independent of both the source promise's world and the job that settles it. */
  world?: number
  /** Registration order for independent cleanup jobs. */
  order?: number
  /** The cell that registered this reaction, independent of the cell settling the promise. */
  tag?: number
  /**
   * The delimited sub-scheduler (`Fx.runDelimited`) that was running when the reaction was registered: its job
   * runs in that scheduler's queue, whichever one is running when the promise settles. Unset outside one.
   */
  owner?: DelimitedSchedulerObj | undefined
}

type ReactionBody =
  | { readonly kind: "await"; readonly frames: Array<Frame>; readonly handlerEnv?: HandlerEnv | undefined }
  | {
      readonly kind: "settle"
      readonly target: Resolving
      /** A branch listening to one retained host result. True copies the delivered data. */
      readonly host?: boolean
    }
  | {
      readonly kind: "handler"
      readonly onFulfilled: Callable | undefined
      readonly onRejected: Callable | undefined
      readonly derived: Resolving
      readonly handlerEnv?: HandlerEnv | undefined
    }
  | { readonly kind: "combinator"; readonly combination: Combination; readonly index: number; called: boolean }
  | {
      readonly kind: "finally"
      readonly cleanup: Callable
      readonly target: Resolving
      readonly site: AstNode | undefined
      readonly handlerEnv?: HandlerEnv | undefined
    }
  | { readonly kind: "finallyCleaned"; readonly target: Resolving }
  | { readonly kind: "finallyOutcome"; readonly target: Resolving; readonly outcome: Completion }
  | {
      readonly kind: "awaitReturn"
      readonly generator: GeneratorObj
      /** The run's own requests to answer before the generator's queue: see `Frame.pending`. */
      readonly pending: Array<GeneratorEntry>
    }
  | {
      readonly kind: "asyncFromSync"
      readonly made: Resolving
      readonly done: boolean
      readonly close: Cursor | undefined
      readonly site: AstNode
    }

/** One queued job, as data: run a settled promise's reaction, adopt a thenable, or start a session cell. */
export type Job = (
  | { readonly kind: "reaction"; readonly reaction: Reaction; readonly settled: Completion }
  | {
      readonly kind: "thenable"
      readonly promise: PromiseObj
      readonly thenable: Obj
      readonly then: Value
      /** The site of the capability whose native adoption will register a settle reaction. */
      readonly site?: AstNode | undefined
      /** The effect handlers active where the thenable was resolved, reinstalled around its `then` call. */
      readonly handlerEnv?: HandlerEnv | undefined
    }
  | {
      readonly kind: "thenable-get"
      readonly promise: PromiseObj
      readonly thenable: Obj
      readonly handlerEnv?: HandlerEnv | undefined
    }
  | { readonly kind: "cell"; readonly frame: Frame; readonly tag: number }
) & { tag?: number; world?: number }

/**
 * How a host call runs, from its function's options (see `Host.Type`): `sync` and `sync-thenable` calls block the job
 * or settle a promise for what the function left pending, `async` calls run concurrently, `idempotent` ones may run
 * again after a suspend, and `durable` ones keep running across it.
 */
export type HostPolicy = "sync" | "sync-thenable" | "async" | "idempotent" | "durable"

/**
 * Host work the program waits on. The VM queues it and hands it to the driver at its next stop; the driver runs it and
 * reports how it ended with `Vm.complete`. A concurrent call's outcome waits in the inbox and settles its promise in a
 * later job; a blocking call stops the VM, and no other job runs until it ends. Its live parts, the host function and
 * what it returned, are never saved: a resumed run finds the function again by `path`.
 */
export class HostCall {
  /** The original host promise now supplies results to shots, even across another outer capture. */
  declare captured?: boolean
  /**
   * Where the call is: `queued` (written ahead, not started), `running` (or in `start` for a durable call),
   * `started` (a durable call whose `start` returned its `data`, now in `wait`), or `completed`.
   */
  status: "queued" | "running" | "started" | "completed" = "queued"
  /** The JSON data a durable call's `start` returned, saved so a resumed run can call `wait(data)`. */
  data: Json | undefined = undefined
  /** The host function, while the call is in progress. */
  fn: Fn<unknown> | DurableFn<unknown> | undefined = undefined
  /** What a host function returned and left pending (an Effect, or a Promise), which the driver waits on. */
  work: unknown = undefined
  /** Whether host functions crossed back among its arguments: they have no data form, so it blocks a suspend. */
  holdsFunctions = false
  /** Owning session cell tag for concurrent cells; undefined for single-run programs. */
  tag: number | undefined = undefined
  /** What the program names it by, where it is among the host globals, and whose hooks save what it returns. */
  readonly label: string
  readonly path: ReadonlyArray<string> | undefined
  readonly owner: string | undefined
  constructor(
    readonly id: number,
    /** The call's stable idempotency key, `<runId>:<callId>`. */
    readonly key: string,
    target: HostTarget,
    readonly policy: HostPolicy,
    /** The arguments as they crossed to the host. */
    public args: ReadonlyArray<unknown>,
    /** The running job waits for it: its outcome continues the frame that asked, before any other job. */
    readonly blocking: boolean,
    /** Settles a concurrent call's promise. */
    readonly resolving: Resolving | undefined,
    /** The call that started the work, where a defect it raises is located. */
    readonly site: AstNode | undefined,
  ) {
    this.label = target.label
    this.path = target.path
    this.owner = target.owner
  }
}

/**
 * CreateResolvingFunctions as data: settles one promise at most once, however many `Resolver`s share it. `reject` takes
 * the failure as thrown; one without a location is located at `site`, the call that created the promise.
 */
export class Resolving {
  done = false
  constructor(
    private readonly scheduler: Settles,
    readonly promise: PromiseObj,
    readonly site: AstNode | undefined,
  ) {}

  /** A guest-held resolver may point into shared state from before a perform. */
  current(): Resolving {
    return this.scheduler.guestResolver(this)
  }

  resolve(resolution: Value): void {
    if (this.done) return
    this.done = true
    this.scheduler.resolveWith(this.promise, resolution, this.site)
  }

  reject(reason: unknown): void {
    if (this.done) return
    this.done = true
    this.scheduler.reject(this.promise, locate(reason, this.site))
  }
}

type Settles = {
  guestResolver(handle: Resolving): Resolving
  resolveWith(promise: PromiseObj, resolution: Value, site?: AstNode): void
  reject(promise: PromiseObj, reason: unknown): void
}

/**
 * Why `Vm.run` stopped:
 * - `done`: the program's body ended, with its completion.
 * - `host`: start `calls`, newly queued host work, in order (a blocking call is last, and the VM continues only once
 *   it completes). With no calls, the VM waits for host work already running to complete.
 * - `slice`: the step budget is used up; let the host run, then continue.
 * - `stuck`: nothing can run or settle any more; `node` is the `await` that waits forever, when one is known.
 * - `hostEffect`: a named operation stopped at a host continuation handler.
 * - `fault`: the job on the stack needs `unloaded`, an unloaded session binding group; load it, then continue.
 */
export type Stop =
  | { readonly kind: "done"; readonly completion: Completion; readonly tag?: number }
  | { readonly kind: "host"; readonly calls: ReadonlyArray<HostCall> }
  | { readonly kind: "fault"; readonly unloaded: UnloadedCell }
  | {
      readonly kind: "hostEffect"
      readonly opName: string
      readonly arg: unknown
      readonly handler: EffectHandler<unknown>
      readonly site: AstNode | undefined
    }
  | { readonly kind: "slice" }
  | { readonly kind: "stuck"; readonly node: AstNode | undefined }
