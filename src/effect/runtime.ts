export * as Runtime from "./runtime.js"

import { type Context, Effect } from "effect"
import { adapt, fromPromise } from "./work.js"
import type { DurableFn, EffectHandler, Fn, Namespace } from "../runtime/contract.js"
import type { Json } from "../data.js"
import { guestFunctionProgram, type PrivateBindings, privatePrefix } from "../runtime/guest-function.js"
import type { ForkProgram, GuestContext, Jsonify } from "../sdk.js"
import type { Diagnostic } from "../runtime/model.js"
import {
  checkMaxBytes,
  compileProgram,
  finishExecution,
  makeProgram,
  type Outcome,
  type Result,
  resumeProgram,
  type Run,
  Script,
  startProgram,
  SuspendError,
  type Suspended,
} from "../runtime/execute.js"
import { abortHostContinuation, resumeHostContinuation, throwHostContinuation } from "../runtime/host-continuations.js"
import { type Globals, makeSetup, type Options, type ProgramOptions, type SuspendOptions } from "../runtime/options.js"
import type { SnapshotError } from "../snapshot/snapshot.js"

export { Script, SuspendError }
export type { Outcome, Result, Run, Suspended }
export type { Globals, Limits, Options, ProgramOptions, SuspendOptions, Translate } from "../runtime/options.js"

/** A reusable confined runtime over host globals. */
export type Runtime<R = never> = {
  /** Runs a program, from its source or a `Script`, to its end. A `ForkProgram<T>` gives a `Result<T>`. */
  readonly execute: {
    <T>(code: ForkProgram<T>, options?: ProgramOptions): Effect.Effect<Result<T>, never, R>
    (code: string | Script, options?: ProgramOptions): Effect.Effect<Result, never, R>
  }
  /**
   * Runs a function written in the host's own source file inside the VM: its source (`fn.toString()`) becomes the
   * program, so the editor highlights and typechecks guest code as ordinary TypeScript. It gets the guest built-ins
   * (`Fx` and `Continuation`, the VM's own even when a binding or host global
   * shadows one) as its first argument and `input`, a JSON value copied into the VM, as its second; what it returns
   * (or its promise settles with) is the result, typed as the JSON it becomes (`Jsonify`).
   *
   * Only the source crosses: the function runs confined, so a host variable it closes over is a `ReferenceError` in
   * the VM (though Bun's transpiler may already have inlined a `const` string or number from an enclosing scope into
   * the source as a literal). Pass host data as `input`. A native or bound function, a class, or an object method has
   * no source the VM can run on its own, and an `input` that isn't JSON can't be copied in: running either is a
   * defect (a `TypeError`).
   */
  readonly run: RunFunction<R>
  /** A program, from its source or a `Script`, ready to run once; nothing runs until `program.run()`. */
  readonly program: (code: string | Script, options?: ProgramOptions) => Program<R>
  /**
   * Parses and compiles a program once into a `Script`, for `program` and `execute` to run many times without doing it
   * again; or the diagnostic a run of it would fail with first (an empty program, a syntax error).
   */
  readonly compile: (
    code: string,
  ) => { readonly ok: true; readonly value: Script } | { readonly ok: false; readonly error: Diagnostic }
  /**
   * A suspended run (its `state`, or that state as bytes) as a program to continue in this runtime, which must be the
   * same build with the same host globals. The state is checked when it runs: `run()` fails with a `SnapshotError`
   * when it can't be resumed here.
   */
  readonly resume: (state: Suspended["state"] | Uint8Array) => Program<R, SnapshotError>
  /** Resumes a serialized host continuation (`k.toBytes()`) with `value`, running against this runtime's services `R`. */
  readonly resumeContinuation: (bytes: Uint8Array, value?: Json) => Effect.Effect<Result, SnapshotError, R>
  /** Resumes a serialized host continuation by throwing `error` at the paused `Fx.perform(...)` call site. */
  readonly throwContinuation: (bytes: Uint8Array, error: Json | Error) => Effect.Effect<Result, SnapshotError, R>
  /** Aborts a serialized host continuation, unwinding its pending `finally` blocks and resource `onAbort` hooks. */
  readonly abortContinuation: (bytes: Uint8Array, reason?: Json) => Effect.Effect<void, SnapshotError, R>
}

/**
 * `runtime.run`'s signature: with no input, the function's second parameter is `undefined`; with one, it is the input's
 * type, and the input is required. The result's value is the JSON the function's return value (or what its promise
 * settles with) becomes.
 */
export type RunFunction<R = never> = {
  <A>(
    fn: (fx: GuestContext, input: undefined) => A,
    input?: undefined,
    options?: ProgramOptions,
  ): Effect.Effect<RunResult<A>, never, R>
  <Input extends Json, A = unknown>(
    fn: (fx: GuestContext, input: Input) => A,
    input: Input,
    options?: ProgramOptions,
  ): Effect.Effect<RunResult<A>, never, R>
}

/** The result of `runtime.run` for a function returning `A`: the JSON its (awaited) return value becomes. */
export type RunResult<A> = Result<Jsonify<Awaited<A>>>

/**
 * One run of a program. `run()` runs it in the current fiber until it ends or is suspended, and owns its host calls:
 * interrupting `run()` interrupts them. A program runs once: running it again is a defect.
 */
export type Program<R = never, E = never> = {
  /** Runs the program until it ends (a `Result`) or is suspended (a `Suspended` with its state). */
  readonly run: () => Effect.Effect<Outcome, E, R>
  /**
   * Saves the run's state and stops it, at once, from another fiber: `run()` then returns the same `Suspended`, and so
   * does this. It fails with a `SuspendError`, leaving the run running, while a host call that can't be suspended is
   * in progress, or when the state can't be saved or is over `options.maxBytes`. A run that already ended gives its
   * result. Before `run()` starts, this waits for it to start.
   */
  readonly suspend: (options?: SuspendOptions) => Effect.Effect<Outcome, SuspendError>
}

/** The Effect environment the host functions among `G` need, at any depth. */
export type Services<G> = ServicesOf<G, []>

type EffectServices<A> = 0 extends 1 & A ? never : A extends Effect.Effect<infer _A, infer _E, infer R> ? R : never

// A host function is recognized at any depth up to the cap before it is looked into further; past the cap the
// runtime needs `GlobalsNestedTooDeep`, which nothing provides, rather than silently needing no service.
type ServicesOf<T, Depth extends ReadonlyArray<unknown>> =
  T extends Fn<infer R> | DurableFn<infer R> | Namespace<infer R> | EffectHandler<infer R>
    ? R
    : T extends (...args: never) => infer Out
      ? EffectServices<Out> | (Depth["length"] extends 8 ? never : ServicesOf<T[keyof T], [...Depth, unknown]>)
      : T extends object
        ? Depth["length"] extends 8
          ? GlobalsNestedTooDeep
          : ServicesOf<T[keyof T], [...Depth, unknown]>
        : never

/**
 * What a runtime needs when its host globals nest objects more than 8 deep, where `Services` stops looking for the
 * services their host functions use: no layer provides it, so running the runtime's programs is a type error until the
 * globals are flattened (or the deep part is put in a `Host.namespace`).
 */
export interface GlobalsNestedTooDeep {
  readonly GlobalsNestedTooDeep: "ForkScript host globals nest objects more than 8 deep; flatten them to type their services"
}

/**
 * Creates a runtime whose programs reach the host globals `options.globals` makes for each run. Throws a `RangeError`
 * for invalid limits.
 */
export const make = <const G extends Globals = {}, const E extends Globals = {}>(
  options: Options<G, E> = {},
): Runtime<Services<G> | Services<E>> => {
  type R = Services<G> | Services<E>
  const setup = { ...makeSetup<R>(options), adapt }
  const prefix = privatePrefix()
  const program = (code: string | Script, programOptions?: ProgramOptions): Program<R> =>
    wrap(makeProgram(() => startProgram(setup, code, programOptions?.bindings, programOptions?.runId)))
  const finish = (code: string | Script, programOptions?: ProgramOptions, privates?: PrivateBindings) =>
    Effect.flatMap(Effect.context<R>(), (services) =>
      fromPromise((signal) =>
        finishExecution(
          makeProgram(() => startProgram(setup, code, programOptions?.bindings, programOptions?.runId, privates)).run({
            signal,
            context: services,
          }),
        ),
      ),
    ) as Effect.Effect<Result, never, R>
  // The overloads differ only in types: a ForkProgram is its source string.
  const execute = ((code: string | Script, programOptions?: ProgramOptions) =>
    finish(code, programOptions)) as Runtime<R>["execute"]
  const run = (fn: unknown, input?: unknown, programOptions?: ProgramOptions): Effect.Effect<Result, never, R> =>
    Effect.suspend(() => {
      const guest = guestFunctionProgram(fn, input, {
        bindings: programOptions?.bindings,
        typescript: setup.typescript === true,
        prefix,
      })
      return finish(guest.code, programOptions, guest.privates)
    })
  return {
    execute,
    run: run as RunFunction<R>,
    program,
    compile: (code) => compileProgram(code, { typescript: setup.typescript }),
    resume: (state) => wrap(makeProgram(() => resumeProgram(setup, state))) as Program<R, SnapshotError>,
    resumeContinuation: (bytes, value) =>
      Effect.flatMap(Effect.context<R>(), (services) =>
        fromPromise((signal) => resumeHostContinuation(setup, bytes, value, { signal, context: services })),
      ) as Effect.Effect<Result, SnapshotError, R>,
    throwContinuation: (bytes, error) =>
      Effect.flatMap(Effect.context<R>(), (services) =>
        fromPromise((signal) => throwHostContinuation(setup, bytes, error, { signal, context: services })),
      ) as Effect.Effect<Result, SnapshotError, R>,
    abortContinuation: (bytes, reason) =>
      Effect.flatMap(Effect.context<R>(), (services) =>
        fromPromise((signal) => abortHostContinuation(setup, bytes, reason, { signal, context: services })),
      ) as Effect.Effect<void, SnapshotError, R>,
  }
}

// The Effect API over a program's Promise one: `run` gives host calls the caller's services, and interrupting it
// aborts the run.
const wrap = <R>(program: ReturnType<typeof makeProgram<R>>): Program<R, never> => ({
  run: () =>
    Effect.flatMap(Effect.context<R>(), (services: Context.Context<R>) =>
      fromPromise((signal) => program.run({ signal, context: services })),
    ),
  suspend: (options) => {
    const maxBytes = options?.maxBytes
    checkMaxBytes(maxBytes)
    return fromPromise(() => program.suspend(maxBytes)) as Effect.Effect<Outcome, SuspendError>
  },
})
