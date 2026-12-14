export * as Runtime from "./runtime.js"

import { type Context, Effect } from "effect"
import { adapt, fromPromise } from "./work.js"
import type { DurableFn, EffectHandler, Fn, Getter, Namespace } from "../runtime/contract.js"
import { abortHostContinuation, resumeHostContinuation, throwHostContinuation } from "../runtime/host-continuations.js"
import type { Json } from "../data.js"
import { privatePrefix, startGuestFunction } from "../runtime/guest-function.js"
import type { ForkProgram, GuestContext, Jsonify } from "../sdk.js"
import type { Diagnostic } from "../runtime/model.js"
import {
  checkMaxBytes,
  compileProgram,
  finishExecution,
  makeProgram,
  type Outcome,
  publicProgramOptions,
  type Result,
  resumeProgram,
  type Run,
  Script,
  startProgram,
  SuspendError,
  type Suspended,
} from "../runtime/execute.js"
import {
  type CompileOptions,
  type Globals,
  makeSetup,
  type Options,
  type ProgramOptions,
  type SuspendOptions,
} from "../runtime/options.js"
import {
  CellSession,
  type RestoreSessionOptions,
  type SessionBinding,
  type SessionBindingKind,
  type SessionOptions,
  type SessionStore,
  type TrimOptions,
  type TrimResult,
  type UnloadResult,
} from "../runtime/session.js"
import { type Snapshot, SnapshotError } from "../snapshot/snapshot.js"
import { warmupVm } from "../runtime/warmup.js"

export { Script, SuspendError }
export type {
  Outcome,
  RestoreSessionOptions,
  Result,
  Run,
  SessionBinding,
  SessionBindingKind,
  SessionOptions,
  SessionStore,
  Suspended,
  TrimOptions,
  TrimResult,
  UnloadResult,
}
export type {
  CompileOptions,
  GlobalObject,
  Globals,
  Limits,
  Options,
  ProgramOptions,
  SuspendOptions,
  Translate,
} from "../runtime/options.js"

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
    options?: CompileOptions,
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
  /** Experimental APIs that may change or be removed without compatibility guarantees. */
  readonly experimental: {
    /** Starts a persistent session whose top-level declarations survive across sequential `eval` calls. */
    readonly session: (options?: SessionOptions) => Session<R>
    /**
     * Restores a saved idle session into this runtime, which must be the same build and provide every host global
     * directly referenced or mutated by the saved state (added or unused removed host globals are allowed).
     * Fails with `SnapshotError` when the state can't be restored here (or lacks a `store` for unloaded bindings).
     */
    readonly restore: (
      state: Snapshot | Uint8Array,
      options?: RestoreSessionOptions,
    ) => Effect.Effect<Session<R>, SnapshotError>
    /**
     * Resumes a session snapshot suspended mid-cell via `session.program(code).suspend()`.
     * Run `program.run()` to finish (or re-suspend) the cell; once it completes, `session` is idle and ready for more cells.
     */
    readonly resume: (
      state: Snapshot | Uint8Array,
      options?: RestoreSessionOptions,
    ) => Effect.Effect<ResumedSession<R>, SnapshotError>
  }
}

/** A restored session with its in-flight suspended cell(s) ready to run once. */
export type ResumedSession<R = never> = {
  readonly session: Session<R>
  /** The first suspended cell's program handle (convenience alias for `programs[0].program`). */
  readonly program: Program<R, SnapshotError>
  /** Every suspended cell's program handle in start order, tagged with its `runId`. */
  readonly programs: ReadonlyArray<{ readonly runId: string; readonly program: Program<R, SnapshotError> }>
}

/** A persistent interpreter session whose cells run in their callers' fibers and may interleave cooperatively at `await`. */
export type Session<R = never> = {
  /** Evaluates code against the session's persistent top-level bindings. */
  readonly eval: (code: string, options?: ProgramOptions) => Effect.Effect<Result, SnapshotError, R>
  /** Returns a one-shot suspendable program that executes one cell against this session's persistent bindings. */
  readonly program: (code: string, options?: ProgramOptions) => Program<R, SnapshotError>
  /** Suspends all currently running cells into one snapshot. Fails with `SuspendError` when idle or blocked. */
  readonly suspend: (options?: SuspendOptions) => Effect.Effect<Suspended, SuspendError>
  /** Unloads cold top-level bindings to the session's `store`, freeing memory. Omit `names` to unload all eligible. */
  readonly unload: (names?: ReadonlyArray<string>) => Effect.Effect<UnloadResult, SuspendError>
  /**
   * Unloads idle groups of bindings to the session's `store`: those unused in the latest `idleCells` cells (default 1)
   * and about `minBytes` encoded bytes or more (default 16 KiB). Cheap when nothing went idle since the last call.
   */
  readonly trim: (options?: TrimOptions) => Effect.Effect<TrimResult, SuspendError>
  /** Saves the idle session to a snapshot. Fails with `SuspendError` while busy or over `options.maxBytes`. */
  readonly save: (options?: SuspendOptions) => Effect.Effect<Snapshot, SuspendError>
  /** Shallow summary of initialized top-level bindings. Never invokes getters, traverses values, or reads `store`. */
  readonly bindings: () => ReadonlyArray<SessionBinding>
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
  T extends Fn<infer R> | DurableFn<infer R> | Getter<infer R> | Namespace<infer R> | EffectHandler<infer R>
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
 * Warms the VM's main loop up, once per process: runs a fixed program that goes through most instructions and kinds of
 * values on a scratch runtime of its own, so the engine compiles the loop for all of them and not only for the first
 * programs a process happens to run. On JavaScriptCore (Bun) a long-lived process that skips it can get 2-4x slower on
 * kinds of programs it runs later. Call it at startup, before the first run, after any `Runtime.make({ engine })`
 * (the engine picks the program). It takes about 35 ms, never touches a runtime or session, never fails, and later
 * runs wait for the first one.
 */
export const warmup: Effect.Effect<void> = Effect.promise(() => warmupVm())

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
  const start = (code: string | Script, options?: ProgramOptions) =>
    makeProgram(() => startProgram(setup, code, publicProgramOptions(options)))
  const finish = (program: ReturnType<typeof makeProgram<R>>) =>
    Effect.flatMap(Effect.context<R>(), (context) =>
      fromPromise((signal) => finishExecution(program.run({ signal, context }))),
    )
  const execute = ((code: string | Script, options?: ProgramOptions) =>
    Effect.suspend(() => finish(start(code, options)))) as Runtime<R>["execute"]
  const run = (fn: unknown, input?: unknown, options?: ProgramOptions) =>
    Effect.suspend(() => finish(makeProgram(() => startGuestFunction(setup, prefix, fn, input, options))))
  return {
    execute,
    run: run as RunFunction<R>,
    program: (code, options) => wrap(start(code, options)),
    compile: (code, compileOptions) =>
      compileProgram(code, { typescript: compileOptions?.typescript ?? setup.typescript }),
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
    experimental: {
      session: (sessionOptions) => wrapSession(CellSession.create(setup, sessionOptions)),
      restore: (state, restoreOptions) =>
        Effect.try({
          try: () => wrapSession<R>(CellSession.restore<R>(setup, state, restoreOptions)),
          catch: (error) => (error instanceof SnapshotError ? error : new SnapshotError(String(error))),
        }),
      resume: (state, restoreOptions) =>
        Effect.try({
          try: () => {
            const resumed = CellSession.resume<R>(setup, state, restoreOptions)
            const programs = resumed.programs.map((item) => ({
              runId: item.runId,
              program: wrap<R>(item.program) as Program<R, SnapshotError>,
            }))
            return {
              session: wrapSession<R>(resumed.session),
              program: programs[0]!.program,
              programs,
            }
          },
          catch: (error) => (error instanceof SnapshotError ? error : new SnapshotError(String(error))),
        }),
    },
  }
}

const wrapSession = <R>(session: CellSession<R>): Session<R> => ({
  eval: (code, programOptions) =>
    Effect.flatMap(Effect.context<R>(), (services: Context.Context<R>) =>
      fromPromise((signal) => session.runCell(code, { ...programOptions, signal, context: services })),
    ) as Effect.Effect<Result, SnapshotError, R>,
  program: (code, programOptions) => wrap<R>(session.cellProgram(code, programOptions)) as Program<R, SnapshotError>,
  suspend: (suspendOptions) => {
    checkMaxBytes(suspendOptions?.maxBytes)
    return fromPromise(() => session.suspend(suspendOptions)) as Effect.Effect<Suspended, SuspendError>
  },
  unload: (names) => fromPromise(() => session.unload(names)) as Effect.Effect<UnloadResult, SuspendError>,
  trim: (trimOptions) => fromPromise(() => session.trim(trimOptions)) as Effect.Effect<TrimResult, SuspendError>,
  save: (suspendOptions) => {
    checkMaxBytes(suspendOptions?.maxBytes)
    return Effect.try({
      try: () => session.save(suspendOptions),
      catch: (error) =>
        error instanceof SuspendError
          ? error
          : new SuspendError({ message: error instanceof Error ? error.message : String(error), running: [] }),
    })
  },
  bindings: () => session.bindings(),
})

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
