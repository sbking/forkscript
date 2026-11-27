export * as Runtime from "./runtime.js"

import { Interrupted } from "./runtime/contract.js"
import type { Diagnostic } from "./runtime/model.js"
import {
  abortHostContinuation,
  checkMaxBytes,
  Compiled,
  compileProgram,
  finishExecution,
  makeProgram,
  type Outcome,
  type Result,
  resumeHostContinuation,
  resumeProgram,
  type Run,
  startProgram,
  SuspendError,
  type Suspended,
  throwHostContinuation,
} from "./runtime/execute.js"
import type { Json } from "./data.js"
import { guestFunctionProgram, type PrivateBindings, privatePrefix } from "./runtime/guest-function.js"
import type { ForkProgram, GuestContext, Jsonify } from "./sdk.js"
import { type Globals, makeSetup, type Options, type ProgramOptions, type SuspendOptions } from "./runtime/options.js"

export { Compiled, SuspendError }
export type { Outcome, Result, Run, Suspended }
export type { Globals, Limits, Options, ProgramOptions, SuspendOptions, Translate } from "./runtime/options.js"

/** How one run is stopped: aborting `signal` makes it reject with an `AbortError`. */
export type RunOptions = {
  readonly signal?: AbortSignal | undefined
}

/** Options for `Runtime.execute`. */
export type ExecuteOptions = ProgramOptions & RunOptions

/** A reusable confined runtime over host globals. */
export type Runtime = {
  /**
   * Runs a program, from its source or compiled, to its end. Rejects with an `AbortError` when `options.signal`
   * aborts. A `ForkProgram<T>` (a `.fork` file's import, say) resolves with a `Result<T>`.
   */
  readonly execute: {
    <T>(code: ForkProgram<T>, options?: ExecuteOptions): Promise<Result<T>>
    (code: string | Compiled, options?: ExecuteOptions): Promise<Result>
  }
  /**
   * Runs a function written in the host's own source file inside the VM, like a browser automation `evaluate`: its
   * source (`fn.toString()`) becomes the program, so the editor highlights and typechecks guest code as ordinary
   * TypeScript. It gets the guest built-ins (`defineEffect`, `returns`, `Effect`, `Handlers`, `Continuation`, the VM's
   * own even when a binding or host global shadows one) as its first argument and `input`, a JSON value copied into the
   * VM, as its second; what it returns (or its promise settles with) is the result, typed as the JSON it becomes
   * (`Jsonify`): `{ count: number }` stays `{ count: number }`, and `undefined` becomes `null`.
   *
   * Only the source crosses: the function runs confined, so a host variable it closes over is a `ReferenceError` in
   * the VM (though Bun's transpiler may already have inlined a `const` string or number from an enclosing scope into
   * the source as a literal). Pass host data as `input` and host capabilities as `globals` or `effects`. Rejects with
   * a `TypeError` for a native or bound function, a class, or an object method, which have no source the VM can run
   * on its own, and for an `input` that isn't JSON (a `Date`, a `Map`, a class instance, a function, a cycle, ...).
   */
  readonly run: RunFunction
  /** A program, from its source or compiled, ready to run once; nothing runs until `program.run()`. */
  readonly program: (code: string | Compiled, options?: ProgramOptions) => Program
  /**
   * Parses and compiles a program once, for `program` and `execute` to run many times without doing it again; or the
   * diagnostic a run of it would fail with first (an empty program, a syntax error).
   */
  readonly compile: (
    code: string,
  ) => { readonly ok: true; readonly compiled: Compiled } | { readonly ok: false; readonly error: Diagnostic }
  /**
   * A suspended run (its `state`, or that state as bytes) as a program to continue in this runtime, which must be the
   * same build with the same host globals. The state is checked when it runs: `run()` rejects with a `SnapshotError`
   * when it can't be resumed here.
   */
  readonly resume: (state: Suspended["state"] | Uint8Array) => Program
  /**
   * Resumes a serialized host continuation (`k.toBytes()` from `Host.effect`), delivering `value` as the result of
   * the paused `Effect.perform(...)`. This runtime's host `effects` may differ from the one that made the bytes (they
   * are looked up again by op name); its host `globals` must be the same, since the saved run holds values bound to
   * them, and bytes from a runtime with other globals are refused.
   */
  readonly resumeContinuation: (bytes: Uint8Array, value?: Json, options?: RunOptions) => Promise<Result>
  /** Resumes a serialized host continuation by throwing `error` at the paused `Effect.perform(...)` call site. */
  readonly throwContinuation: (bytes: Uint8Array, error: Json | Error, options?: RunOptions) => Promise<Result>
  /** Aborts a serialized host continuation, unwinding its pending `finally` blocks and resource `onAbort` hooks. */
  readonly abortContinuation: (bytes: Uint8Array, reason?: Json, options?: RunOptions) => Promise<void>
}

/**
 * `runtime.run`'s signature: with no input, the function's second parameter is `undefined`; with one, it is the input's
 * type, and the input is required. The result's value is the JSON the function's return value (or what its promise
 * settles with) becomes.
 */
export type RunFunction = {
  <A>(fn: (fx: GuestContext, input: undefined) => A, input?: undefined, options?: ExecuteOptions): Promise<RunResult<A>>
  <Input extends Json, A = unknown>(
    fn: (fx: GuestContext, input: Input) => A,
    input: Input,
    options?: ExecuteOptions,
  ): Promise<RunResult<A>>
}

/** The result of `runtime.run` for a function returning `A`: the JSON its (awaited) return value becomes. */
export type RunResult<A> = Result<Jsonify<Awaited<A>>>

/**
 * One run of a program. Aborting `run`'s signal stops it and its host calls, and it rejects with an `AbortError`;
 * host work that ignores its call's signal is not waited for. A program runs once: running it again throws.
 */
export type Program = {
  /** Runs the program until it ends (a `Result`) or is suspended (a `Suspended` with its state). */
  readonly run: (options?: RunOptions) => Promise<Outcome>
  /**
   * Saves the run's state and stops it, at once: `run()` then resolves with the same `Suspended`, and so does this. It
   * rejects with a `SuspendError`, leaving the run running, while a host call that can't be suspended is in progress,
   * or when the state can't be saved or is over `options.maxBytes`. A run that already ended gives its result. Before
   * `run()` starts, this waits for it to start.
   */
  readonly suspend: (options?: SuspendOptions) => Promise<Outcome>
}

/**
 * Creates a runtime whose programs reach the host globals `options.globals` makes for each run. Throws a `RangeError`
 * for invalid limits.
 */
export const make = <const G extends Globals = {}, const E extends Globals = {}>(
  options: Options<G, E> = {},
): Runtime => {
  const setup = makeSetup<never>(options)
  const prefix = privatePrefix()
  const start = (code: string | Compiled, programOptions?: ProgramOptions, privates?: PrivateBindings) =>
    makeProgram(() => startProgram(setup, code, programOptions?.bindings, programOptions?.runId, privates))
  // The overloads differ only in types: a ForkProgram is its source string.
  const execute = ((code: string | Compiled, executeOptions?: ExecuteOptions): Promise<Result> =>
    aborting(
      finishExecution(start(code, executeOptions).run({ signal: executeOptions?.signal })),
      executeOptions?.signal,
    )) as Runtime["execute"]
  const run = async (fn: unknown, input?: unknown, executeOptions?: ExecuteOptions): Promise<Result> => {
    const guest = guestFunctionProgram(fn, input, {
      bindings: executeOptions?.bindings,
      typescript: setup.typescript === true,
      prefix,
    })
    const program = start(guest.code, executeOptions, guest.privates)
    return aborting(finishExecution(program.run({ signal: executeOptions?.signal })), executeOptions?.signal)
  }
  return {
    execute,
    run: run as RunFunction,
    program: (code, programOptions) => wrap(start(code, programOptions)),
    compile: (code) => compileProgram(code, { typescript: setup.typescript }),
    resume: (state) => wrap(makeProgram(() => resumeProgram(setup, state))),
    resumeContinuation: (bytes, value, runOptions) =>
      aborting(resumeHostContinuation(setup, bytes, value, { signal: runOptions?.signal }), runOptions?.signal),
    throwContinuation: (bytes, error, runOptions) =>
      aborting(throwHostContinuation(setup, bytes, error, { signal: runOptions?.signal }), runOptions?.signal),
    abortContinuation: (bytes, reason, runOptions) =>
      aborting(abortHostContinuation(setup, bytes, reason, { signal: runOptions?.signal }), runOptions?.signal),
  }
}

const wrap = (program: ReturnType<typeof makeProgram<never>>): Program => ({
  run: (runOptions) => aborting(program.run({ signal: runOptions?.signal }), runOptions?.signal),
  suspend: async (suspendOptions) => {
    checkMaxBytes(suspendOptions?.maxBytes)
    return program.suspend(suspendOptions?.maxBytes)
  },
})

// An aborted run rejects with a DOMException named "AbortError", as `fetch` does; its cause is the signal's reason.
const aborting = <A>(promise: Promise<A>, signal: AbortSignal | undefined): Promise<A> =>
  promise.catch((error: unknown) => {
    if (!(error instanceof Interrupted)) throw error
    const abort = new DOMException("The run was aborted.", "AbortError")
    if (signal?.reason !== undefined) Object.defineProperty(abort, "cause", { value: signal.reason, configurable: true })
    throw abort
  })
