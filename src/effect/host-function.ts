export * as Host from "./host-function.js"

import { Effect } from "effect"
import type { Json } from "../data.js"
import {
  type Call,
  DurableFn,
  type DurableCall,
  EffectHandler,
  Fn,
  type HostContinuation as BaseHostContinuation,
  Namespace,
  type Snapshot,
  type Type,
} from "../runtime/contract.js"
import { type RestoreAction, type Result, runHostContinuation } from "../runtime/execute.js"
import { HostFailure } from "../runtime/model.js"
import { adapt, fromPromise, work } from "./work.js"

// Host functions a program calls as globals. Arguments cross into the host as copies (`Date`, `Map`, `Set`,
// `Uint8Array`, `URL`, `Headers`, errors, plain data), and results cross back the same way; a function inside a
// result is callable too. A host function may return a value, a Promise, or an Effect, and an Effect's requirements
// join the runtime's environment. An Effect runs as `HostWork` with the services the run was started with.

export type EffectHostContinuation<R = never> = BaseHostContinuation<Effect.Effect<Result, never, R>> & {
  readonly abort: (reason?: unknown) => Effect.Effect<void, never, R>
}

export type { Call, DurableCall, Snapshot, Type }
export { DurableFn, EffectHandler, Fn, Namespace }

export type Options =
  | {
      readonly type?: "sync" | "sync-thenable"
      readonly idempotent?: false
      readonly snapshot?: Snapshot | undefined
      /**
       * Lets a program call the function with `new`, as it would a class. `new` calls it the same way a plain call
       * does, and the program gets what it returns.
       */
      readonly constructible?: boolean
      /**
       * Lets the program pass back a function that was inside a result, on its own or inside an argument: it arrives
       * as the host function itself, and the run can't be suspended until the call completes. Without it, such a
       * function is treated like any other function in an argument (see `Runtime.Translate`).
       */
      readonly takesFunctions?: boolean
    }
  | {
      readonly type: "async"
      /**
       * Safe to run twice: a suspend interrupts a call in progress, and the resumed run calls it again with the same
       * key. Without it, a suspend fails while a call is in progress.
       */
      readonly idempotent?: boolean
      readonly snapshot?: Snapshot | undefined
      readonly constructible?: boolean
      readonly takesFunctions?: boolean
    }

export { HostFailure as Failure }

type Requirements<A> = A extends Effect.Effect<infer _A, infer _E, infer R> ? R : never

/** A host function: `f` gets the program's arguments, as they crossed, and the call. */
export const fn = <F extends (args: ReadonlyArray<any>, call: Call) => unknown>(
  f: F,
  options: Options = {},
): Fn<Requirements<ReturnType<F>>> =>
  new Fn(
    (args, call) => {
      return adapt(f(args, call))
    },
    options.type ?? "sync",
    options.type === "async" && options.idempotent === true,
    options.snapshot,
    options.constructible === true,
    options.takesFunctions === true,
    f,
  )

/**
 * A host function whose work keeps running across a suspend. `start` begins it and gives JSON data, kept in a saved
 * run; `wait(data)` runs right after, and again after a resume, for the result. `cancel(data)` runs only when the run
 * is interrupted, or ends with the work still running. The program always gets a promise.
 */
export const durableFn = <Data extends Json, R = never>(options: {
  readonly start: (args: ReadonlyArray<any>, call: Call) => Effect.Effect<Data, unknown, R>
  readonly wait: (data: Data, call: DurableCall) => Effect.Effect<unknown, unknown, R>
  readonly cancel: (data: Data, call: DurableCall) => Effect.Effect<void, unknown, R>
}): DurableFn<R> =>
  new DurableFn<R>(
    (args, call) => work(Effect.suspend(() => options.start(args, call))),
    (data, call) => work(Effect.suspend(() => options.wait(data as Data, call))),
    (data, call) => work(Effect.suspend(() => options.cancel(data as Data, call))),
  )

/**
 * A lazy object of host functions, for catalogs too large to build as objects. `keys(path)` lists the names under a
 * path, for `Object.keys` and `for...in`; `resolve(path)` gives the function a call reaches, or a failure (see
 * `missing`) the call throws. Any path can be read, so `ns.a.b` is a path whether or not anything is there.
 */
export const namespace = <R = never>(options: {
  readonly keys: (path: ReadonlyArray<string>) => ReadonlyArray<string>
  readonly resolve: (path: ReadonlyArray<string>) => Fn<R> | DurableFn<R> | HostFailure
}): Namespace<R> => new Namespace(options.keys, options.resolve)

/**
 * A full host algebraic effect handler receiving `(arg, k, call)` that may return an Effect requiring services `R`.
 * Its continuation's shots are Effects: each restored run gets the resuming fiber's services, and interrupting the
 * fiber aborts that run.
 */
export const effect = <A = any, F extends (arg: A, k: EffectHostContinuation<any>, call: Call) => unknown = (arg: A, k: EffectHostContinuation<any>, call: Call) => unknown>(
  handler: F,
): EffectHandler<Requirements<ReturnType<F>>> =>
  new EffectHandler<Requirements<ReturnType<F>>>((arg, k, call) => adapt(handler(arg as A, effectContinuation(k), call)))

// The Effect API over a `Host.effect` continuation's Promise one.
const effectContinuation = (raw: BaseHostContinuation<Promise<unknown>>): EffectHostContinuation<any> => {
  const shot = (action: RestoreAction) =>
    Effect.flatMap(Effect.context<any>(), (services) =>
      fromPromise((signal) => runHostContinuation(raw, action, { signal, context: services })),
    )
  return {
    op: raw.op,
    get used() {
      return raw.used
    },
    get aborted() {
      return raw.aborted
    },
    toBytes: () => raw.toBytes(),
    resume: (value?: unknown) => shot({ kind: "resume", value }) as Effect.Effect<Result>,
    throw: (error: unknown) => shot({ kind: "throw", error }) as Effect.Effect<Result>,
    abort: (reason?: unknown) => Effect.asVoid(shot({ kind: "abort", reason })),
  }
}

/** A failure with its own diagnostic `kind` and `suggestions`, to throw or fail with from a host function. */
export const fail = (kind: string, message: string, suggestions?: ReadonlyArray<string>): HostFailure =>
  new HostFailure(kind, message, suggestions)

/** What `resolve` gives for a path with no function: calling it throws this failure. */
export const missing = (message: string, suggestions?: ReadonlyArray<string>, kind = "ExecutionFailure"): HostFailure =>
  new HostFailure(kind, message, suggestions)
