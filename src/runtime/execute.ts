import { parse, type Program } from "acorn"
import { fromJson, type Json } from "../data.js"
import {
  type Call,
  DurableFn,
  EffectHandler,
  Fn as HostFn,
  type HostContinuation,
  HostWork,
  Interrupted,
} from "./contract.js"
import { fromBytes, header, type Snapshot, SnapshotError, toBytes } from "../snapshot/snapshot.js"
import { normalizeError } from "./errors.js"
import { hostGlobals } from "./extensions.js"
import { createBuiltins } from "./intrinsics.js"
import { Interpreter } from "./interpreter.js"
import type { Value } from "./objects.js"
import { type Diagnostic, formatLocation, PendingThrow, sourceLocation, Throw } from "./model.js"
import { CANCELLED, Driver, SUSPENDED } from "./driver.js"
import { abrupt, type Completion, Interruption, normal } from "./signals.js"
import { Source } from "./source.js"
import { compileCodes, type Vm } from "../vm.js"
import type { PrivateBindings } from "./guest-function.js"
import type { Code } from "../code.js"
import type { Translate } from "../runtime.js"
import { stripTypeScript } from "../typescript.js"
import { continuationKeyBytes, openSealed, seal } from "./seal.js"

/**
 * A suspend that failed, leaving the run running: `running` names each host call that blocked it by its key and its
 * path (for example `sleep` or `store.get`). Empty when the state couldn't be saved or was too large.
 */
export class SuspendError extends Error {
  readonly _tag = "SuspendError"
  override readonly name = "SuspendError"
  readonly running: ReadonlyArray<{ readonly key: string; readonly path: string }>
  constructor(props: { readonly message: string; readonly running: ReadonlyArray<{ readonly key: string; readonly path: string }> }) {
    super(props.message)
    this.running = props.running
  }
}

/** How one run is started: `signal` interrupts it (it then rejects with `Interrupted`); `context` goes to host calls. */
export type RunOptions = {
  readonly signal?: AbortSignal | undefined
  readonly context?: unknown
}

/**
 * A program's one run: `start` makes it when `run()` is called, and a suspend waits for it. Running it twice rejects.
 * `suspend` throws a `RangeError` at once for an invalid `maxBytes`.
 */
export const makeProgram = <R>(start: () => Running<R>) => {
  let claimed = false
  const started = Promise.withResolvers<Running<R>>()
  started.promise.catch(() => {})
  return {
    run: async (options?: RunOptions): Promise<Outcome> => {
      if (claimed) throw new Error("A program runs once; make another with runtime.program or runtime.resume.")
      claimed = true
      const running = attempt(start)
      if (!running.ok) {
        started.reject(new SuspendError({ message: "The program didn't start.", running: [] }))
        throw running.error
      }
      started.resolve(running.value)
      return running.value.run(options)
    },
    suspend: (maxBytes?: number): Promise<Outcome> => {
      checkMaxBytes(maxBytes)
      return started.promise.then((running) => running.suspend(maxBytes))
    },
  }
}

export const checkMaxBytes = (maxBytes: number | undefined): void => {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new RangeError("maxBytes must be a safe integer greater than or equal to 0.")
  }
}

/**
 * A run that ended: its value, or the diagnostic it failed with, plus its logs and its `run.metadata` at the end. `T` is
 * the value's type, `Json` unless the program's result type is known (`runtime.run`, or `execute` of a `ForkProgram`).
 *
 * A value too large for `limits.maxOutputBytes` comes back cut short, as a string holding the start of its JSON and a
 * note saying so, and `valueTruncated` is `true`; check it before reading a typed value's fields:
 * `if (res.ok && !res.valueTruncated) res.value.count`.
 */
export type Result<T = Json> =
  | {
      readonly ok: true
      readonly value: T
      /** Absent (or `false`) when `value` is the whole value. */
      readonly valueTruncated?: false
      readonly warnings?: ReadonlyArray<Diagnostic>
      readonly logs?: ReadonlyArray<string>
      readonly truncated?: boolean
      readonly metadata: Json
    }
  | {
      readonly ok: true
      /** The start of the value's JSON text and a note on its size: not a `T`. */
      readonly value: string
      /** `limits.maxOutputBytes` cut the value short. */
      readonly valueTruncated: true
      readonly warnings?: ReadonlyArray<Diagnostic>
      readonly logs?: ReadonlyArray<string>
      readonly truncated: true
      readonly metadata: Json
    }
  | {
      readonly ok: false
      readonly error: Diagnostic
      readonly logs?: ReadonlyArray<string>
      readonly truncated?: boolean
      readonly metadata: Json
    }

/** A run stopped by `program.suspend`: its whole state, to resume with `Runtime.resume`. */
export type Suspended = {
  readonly ok: "suspended"
  readonly state: Snapshot
}

/** How a run of a program ended: its result, or its saved state once suspended. */
export type Outcome<T = Json> = Result<T> | Suspended

/**
 * One run of a program, as its host globals see it. `metadata` is the host's own state for the run, as JSON: saved
 * with a suspended run and given back on resume, and in the run's result.
 */
export type Run = {
  readonly id: string
  metadata: Json
}

/** The budgets every run of a runtime gets. Time counts active time only, across every resume of a run. */
export type Limits = {
  readonly timeoutMs: number | undefined
  readonly maxOutputBytes: number | undefined
}

type Globals<R> = (ctx: Interpreter<R>) => ReadonlyArray<readonly [string, Value]>

/** How a runtime runs programs: its limits and host globals, shared by every run it starts. */
export type Setup<R> = {
  readonly limits: Limits
  readonly translate?: Required<Translate> | undefined
  /** Turns what a plain host function (one inside a result, or among the globals) returned into a value, a Promise or `HostWork`. */
  readonly adapt?: ((value: unknown, call: Call) => unknown) | undefined
  /** Each run's host globals (see `Host`): made when it starts, and again for a restored run. */
  readonly globals?: ((run: Run) => Readonly<Record<string, unknown>>) | undefined
  /** Each run's host effect comodels, invoked for unhandled guest `Effect.perform(...)` calls. */
  readonly effects?: ((run: Run) => Readonly<Record<string, unknown>>) | undefined
  /** Module names that load a global, beyond its own name; see `Runtime.Options`. */
  readonly modules?: Readonly<Record<string, string>> | undefined
  /** Globals made as program values (a test harness), made again the same way for a restored run. */
  readonly programGlobals?: Globals<R> | undefined
  /** Strip TypeScript type annotations before parsing guest code. */
  readonly typescript?: boolean | undefined
  /** The secret sealing this runtime's continuation bytes (see `Options.continuationKey`); random when absent. */
  readonly continuationKey?: Uint8Array | undefined
}

// A setup made without a key (an internal harness) gets one random key for its lifetime.
const generatedKeys = new WeakMap<object, Uint8Array>()
const keyOf = <R>(setup: Setup<R>): Uint8Array => {
  if (setup.continuationKey !== undefined) return setup.continuationKey
  let key = generatedKeys.get(setup)
  if (key === undefined) generatedKeys.set(setup, (key = continuationKeyBytes(undefined)))
  return key
}

/** Turns a suspended outcome into a failure, for callers that only run programs to their end. */
export const finishExecution = async (outcome: Promise<Outcome>): Promise<Result> => {
  const ended = await outcome
  if (ended.ok !== "suspended") return ended
  return {
    ok: false,
    error: { kind: "ExecutionFailure", message: "The program suspended, which isn't supported here." },
    metadata: ended.state.header.metadata,
  }
}

/**
 * A program compiled once to run many times, in any runtime: its parse and its bytecode, which no run changes. A run
 * of it is the same as a run of its source, and so is a state saved from one.
 */
export class Compiled {
  /** @internal */
  constructor(
    /** The program's source. */
    readonly code: string,
    /** @internal */
    readonly source: Source,
    /** @internal */
    readonly codes: ReadonlyArray<Code> | RangeError,
  ) {}
}

/**
 * Parses and compiles a program, or gives the diagnostic its run would fail with before running anything: an empty
 * program or a syntax error. Unsupported syntax still fails where it runs, as from source.
 */
export const compileProgram = (
  code: string,
  options?: { readonly typescript?: boolean | undefined },
): { readonly ok: true; readonly compiled: Compiled } | { readonly ok: false; readonly error: Diagnostic } => {
  if (code.trim().length === 0) return { ok: false, error: { kind: "ParseError", message: "Code cannot be empty." } }
  let jsCode = code
  if (options?.typescript) {
    try {
      jsCode = stripTypeScript(code)
    } catch (error) {
      return {
        ok: false,
        error: {
          kind: "ParseError",
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
  const parsed = parseProgram(jsCode)
  if (!parsed.ok) return parsed
  return { ok: true, compiled: new Compiled(jsCode, parsed.source, compileCodes(parsed.source)) }
}

/** A program ready to run on the VM: nothing runs until `run`. */
export const startProgram = <R>(
  setup: Setup<R>,
  code: string | Compiled,
  bindings?: Readonly<Record<string, Json>>,
  runId: string = crypto.randomUUID(),
  privates?: PrivateBindings,
): Running<R> =>
  new Running(setup, 0, () => {
    const compiled =
      typeof code === "string"
        ? compileProgram(code, { typescript: setup.typescript })
        : { ok: true as const, compiled: code }
    if (!compiled.ok) return { ok: false, error: compiled.error, metadata: null }
    const run: Run = { id: runId, metadata: null }
    const runtime = instantiate(setup, run, bindings, privates)
    runtime.vm.hosts.runId = runId
    runtime.vm.start(compiled.compiled.source, compiled.compiled.codes)
    return [runtime, run] as const
  })

/**
 * Restores a saved run into this runtime, under the limits it was saved with, ready to run as `startProgram`'s.
 * Fails with a `SnapshotError` when the state can't be read or belongs to another build, other host globals, or other
 * sources, or when a durable call it waits on has no durable function at its path any more.
 */
export const resumeProgram = <R>(
  setup: Setup<R>,
  saved: Snapshot | Uint8Array | unknown,
): Running<R> => {
  try {
      const state = saved instanceof Uint8Array ? fromBytes(saved) : saved
      const saw = header(state)
      const resumed: Setup<R> = {
        ...setup,
        continuationKey: keyOf(setup),
        limits: {
          timeoutMs: saw.limits.timeoutMs ?? undefined,
          maxOutputBytes: saw.limits.maxOutputBytes ?? undefined,
        },
      }
      const run: Run = { id: saw.runId, metadata: saw.metadata }
      const fresh = instantiate(resumed, run)
      const snapshot = restoreInto(state, fresh.vm)
      for (const call of fresh.vm.calls()) {
        if (call.status !== "started") continue
        if (call.path === undefined || !(fresh.hosts?.resolve(call.path) instanceof DurableFn)) {
          throw new SnapshotError(
            `The pending durable call ${call.key} (${call.label}) cannot resume because that function is no longer a durable function in this runtime.`,
          )
        }
      }
      return new Running(resumed, snapshot.header.budget.activeMs, () => [fresh, run] as const, true)
  } catch (error) {
    throw error instanceof SnapshotError ? error : new SnapshotError(String(error))
  }
}

// Sources restored recently, by text: the AST is never changed, so runs restored from the same program share it.
const restoredSources = new Map<string, Source>()

const restoreInto = (saved: unknown, vm: Vm): Snapshot =>
  vm.restore(saved, {
    parse: (code) => {
      const known = restoredSources.get(code)
      if (known !== undefined) return known
      const parsed = parseProgram(code)
      if (!parsed.ok) throw new SnapshotError(`A saved source no longer parses: ${parsed.error.message}`)
      if (restoredSources.size >= 16) restoredSources.delete(restoredSources.keys().next().value!)
      restoredSources.set(code, parsed.source)
      return parsed.source
    },
    interruption: () => new Interruption(),
  })

const HOST_CONTINUATION_FORMAT = "forkscript-host-continuation-v1"

type HostContinuationEnvelope = {
  readonly format: typeof HOST_CONTINUATION_FORMAT
  readonly op: string
  readonly snapshot: Snapshot
}

// Host continuation bytes are sealed with the runtime's continuation key (see `seal.ts`): only a runtime holding the
// same key restores them, and it checks the seal before parsing anything.
const encodeHostContinuation = (key: Uint8Array, op: string, snapshot: Snapshot): Uint8Array =>
  seal(key, HOST_CONTINUATION_FORMAT, new TextEncoder().encode(JSON.stringify({ format: HOST_CONTINUATION_FORMAT, op, snapshot })))

const decodeHostContinuation = (key: Uint8Array, bytes: Uint8Array): HostContinuationEnvelope => {
  if (!(bytes instanceof Uint8Array)) throw new SnapshotError("Invalid host continuation bytes: expected a Uint8Array.")
  const opened = openSealed(key, HOST_CONTINUATION_FORMAT, bytes)
  if (!opened.ok) throw new SnapshotError(`Invalid host continuation bytes: ${opened.reason}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(opened.payload))
  } catch (err) {
    throw new SnapshotError(`Invalid host continuation bytes: ${String(err)}`)
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    (parsed as HostContinuationEnvelope).format !== HOST_CONTINUATION_FORMAT
  ) {
    throw new SnapshotError("Invalid host continuation payload format.")
  }
  return parsed as HostContinuationEnvelope
}

// How each `Host.effect` continuation handed to a handler runs a shot (see `Running`'s host effect stop).
const continuationShots = new WeakMap<
  object,
  (action: RestoreAction, options: RunOptions | undefined) => Promise<Result | undefined>
>()

/**
 * Runs a shot of a `Host.effect` continuation `k` under `options` rather than the run that made it: the Effect adapter
 * (`forkscript/effect`) runs each shot with the resuming fiber's abort signal and services. Counts shots, refuses an
 * aborted continuation, and hands durable work over, as `k.resume`/`k.throw`/`k.abort` do. An abort (or a repeated
 * one) gives no result.
 */
export const runHostContinuation = (
  k: HostContinuation,
  action: RestoreAction,
  options: RunOptions,
): Promise<Result | undefined> => {
  const shoot = continuationShots.get(k)
  if (shoot === undefined) return Promise.reject(new TypeError("Not a host continuation handed to a Host.effect handler."))
  return shoot(action, options)
}

/** What a restored host continuation does at its paused `Effect.perform`. */
export type RestoreAction =
  | { readonly kind: "resume"; readonly value: unknown }
  | { readonly kind: "throw"; readonly error: unknown }
  | { readonly kind: "abort"; readonly reason: unknown }

const runRestoredHostContinuation = async <R>(
  setup: Setup<R>,
  snapshot: Snapshot,
  action: RestoreAction,
  options?: RunOptions,
  /**
   * Called once the restored run exists and the action has been applied to it, just before it starts. Nothing in this
   * function awaits before then, so a caller learns synchronously whether the replacement run was created.
   */
  onReady?: () => void,
): Promise<Result> => {
  const saw = header(snapshot)
  const resumed: Setup<R> = {
    ...setup,
    continuationKey: keyOf(setup),
    limits: {
      timeoutMs: setup.limits.timeoutMs ?? saw.limits.timeoutMs ?? undefined,
      maxOutputBytes: setup.limits.maxOutputBytes ?? saw.limits.maxOutputBytes ?? undefined,
    },
  }
  const run: Run = { id: saw.runId, metadata: saw.metadata }
  let fresh: Interpreter<R>
  try {
    fresh = prepareRestored(resumed, run, snapshot, action)
  } catch (error) {
    throw hostSideError(error)
  }
  onReady?.()
  const running = new Running(resumed, saw.budget.activeMs, () => [fresh, run] as const, true)
  return finishExecution(running.run(options))
}

/**
 * A failure the VM raised before a restored run started (a resume value that can't cross into the program), as the
 * host-side error the caller's promise rejects with, rather than the VM's internal record of it.
 */
const hostSideError = (error: unknown): unknown => {
  if (error instanceof PendingThrow) {
    const Type = hostErrorTypes[error.type] ?? Error
    return new Type(error.message)
  }
  if (error instanceof Throw) return new Error(normalizeError(error).message)
  return error
}

const hostErrorTypes: Readonly<Record<string, ErrorConstructor>> = {
  Error,
  TypeError,
  RangeError,
  ReferenceError,
  SyntaxError,
  URIError,
  EvalError,
}

/** A fresh instance holding `snapshot`'s state, with `action` applied at the paused `Effect.perform`. */
const prepareRestored = <R>(
  resumed: Setup<R>,
  run: Run,
  snapshot: Snapshot,
  action: RestoreAction,
): Interpreter<R> => {
  const fresh = instantiate(resumed, run)
  restoreInto(snapshot, fresh.vm)
  if (action.kind === "resume") {
    const val =
      fresh.hosts !== undefined
        ? fresh.hosts.fromHost(action.value, "continuation.resume", undefined)
        : fromJson(fresh, (action.value as Json) ?? null)
    fresh.vm.resumeFromHostEffect(val)
  } else if (action.kind === "throw") {
    const errVal =
      action.error instanceof Error
        ? action.error
        : new Throw(
            fresh.hosts !== undefined
              ? fresh.hosts.fromHost(action.error, "continuation.throw", undefined)
              : fromJson(fresh, (action.error as Json) ?? null),
          )
    fresh.vm.throwFromHostEffect(errVal)
  } else {
    const reasonVal =
      fresh.hosts !== undefined
        ? fresh.hosts.fromHost(action.reason, "continuation.abort", undefined)
        : fromJson(fresh, (action.reason as Json) ?? null)
    fresh.vm.abortFromHostEffect(reasonVal)
  }
  return fresh
}

/** Resumes a serialized host continuation (`k.toBytes()`) with `value` inside `setup` (allowing hot-swapped handlers). */
export const resumeHostContinuation = async <R>(
  setup: Setup<R>,
  bytes: Uint8Array,
  value?: unknown,
  options?: RunOptions,
): Promise<Result> => {
  const env = decodeHostContinuation(keyOf(setup), bytes)
  return runRestoredHostContinuation(setup, env.snapshot, { kind: "resume", value }, options)
}

/** Resumes a serialized host continuation (`k.toBytes()`) by throwing `error` at the paused `Effect.perform` site. */
export const throwHostContinuation = async <R>(
  setup: Setup<R>,
  bytes: Uint8Array,
  error: unknown,
  options?: RunOptions,
): Promise<Result> => {
  const env = decodeHostContinuation(keyOf(setup), bytes)
  return runRestoredHostContinuation(setup, env.snapshot, { kind: "throw", error }, options)
}

/** Aborts a serialized host continuation (`k.toBytes()`), running its pending `finally` blocks and resource guards. */
export const abortHostContinuation = async <R>(
  setup: Setup<R>,
  bytes: Uint8Array,
  reason?: unknown,
  options?: RunOptions,
): Promise<void> => {
  const env = decodeHostContinuation(keyOf(setup), bytes)
  await runRestoredHostContinuation(setup, env.snapshot, { kind: "abort", reason }, options)
}

// Wraps a Promise returned by a host effect comodel into a blocking HostWork so `Effect.perform` stays colorless.
const promiseToHostWork = (promise: Promise<unknown>): HostWork =>
  new HostWork((_context, done) => {
    let cancelled = false
    promise.then(
      (value) => {
        if (!cancelled) done({ ok: true, value })
      },
      (error) => {
        if (!cancelled) done({ ok: false, error })
      },
    )
    return () => {
      cancelled = true
    }
  })

// Normalizes a host effect entry (Host.fn or plain function) into a blocking HostFn for colorless `Effect.perform`.
const wrapHostEffect = (
  entry: unknown,
  adapt: ((value: unknown, call: Call) => unknown) | undefined,
): HostFn<unknown> => {
  const invoke = (args: ReadonlyArray<unknown>, call: Call): unknown => {
    let res: unknown
    if (entry instanceof HostFn) {
      res = entry.run(args, call)
    } else if (typeof entry === "function") {
      res = (entry as (arg: unknown, call: Call) => unknown)(args[0], call)
    } else {
      throw new TypeError("Host effect handler must be a function or Host.fn.")
    }
    if (adapt !== undefined) res = adapt(res, call)
    if (res instanceof Promise) return promiseToHostWork(res)
    return res
  }
  return new HostFn(invoke, "sync", false, undefined, false, false)
}

// A new runtime for a run: intrinsics, the host globals, host effects, the program's bindings, `runtime.run`'s private
// bindings, and its VM.
const instantiate = <R>(
  setup: Setup<R>,
  run: Run,
  bindings?: Readonly<Record<string, Json>>,
  privates?: PrivateBindings,
): Interpreter<R> => {
  const effectValues: Array<readonly [string, Value]> = []
  const effectHandlers: Array<readonly [string, EffectHandler<unknown>]> = []
  const ctx = new Interpreter<R>({
    builtins: createBuiltins(),
    logs: [],
    modules: setup.modules,
    globals: (ctx) => {
      const programGlobals = setup.programGlobals?.(ctx) ?? []
      const userGlobals = setup.globals?.(run)
      const userEffects = setup.effects?.(run)
      if (userGlobals === undefined && userEffects === undefined) return [...programGlobals]
      // Full `Host.effect` handlers stop the VM with their continuation; every other effect is a tail-resumptive
      // comodel, a blocking host call converted along with the globals (and kept apart from them).
      const tailEffects: Record<string, unknown> = {}
      for (const [name, handler] of Object.entries(userEffects ?? {})) {
        if (handler instanceof EffectHandler) effectHandlers.push([name, handler])
        else tailEffects[name] = wrapHostEffect(handler, setup.adapt)
      }
      const converted = hostGlobals(ctx, userGlobals ?? {}, setup.translate, setup.adapt, tailEffects)
      effectValues.push(...converted.effects)
      return [...programGlobals, ...converted]
    },
    effects: () => effectValues,
    effectHandlers,
    continuationKey: keyOf(setup),
    bindings:
      bindings === undefined
        ? undefined
        : (ctx) => Object.entries(bindings).map(([name, value]) => [name, fromJson(ctx, value)] as const),
    privateBindings:
      privates === undefined
        ? undefined
        : (ctx) => [
            ...privates.intrinsics.map(([name, intrinsic]) => [name, ctx.prelude.scope.get(intrinsic)] as const),
            ...(privates.input === undefined ? [] : [[privates.input[0], fromJson(ctx, privates.input[1])] as const]),
          ],
  })
  if (roundTrip) ctx.vm.tripEvery = ROUND_TRIP_TICKS
  return ctx
}

/**
 * The round-trip test mode: at every host stop and every slice, which come every few loop back-edges and calls, a run's
 * state is saved to bytes and restored into a brand-new runtime, which continues the run. It proves the VM's state is
 * plain data at every step. Internal: only the test suite turns it on (`bun run test:roundtrip`).
 */
let roundTrip = false
export const setRoundTrip = (enabled: boolean) => {
  roundTrip = enabled
}
const ROUND_TRIP_TICKS = 2
const ROUND_TRIP_MAX = 200

/** One run's state: the runtime it is in now (restoring swaps it), its driver, and how much active time it used. */
export class Running<R> {
  private ctx!: Interpreter<R>
  private run_!: Run
  private driver!: Driver
  private startedAt = 0
  // Set once the program's body ends, and once a suspend saved the run: either way, `done` gets the outcome next.
  private finished = false
  private suspended: Suspended | undefined
  private trips = 0
  // Checkpoints to let pass before the next round trip, so a large state is not saved at every one.
  private skip = 0
  private readonly started = Promise.withResolvers<void>()
  private readonly done = Promise.withResolvers<Outcome>()

  constructor(
    private readonly setup: Setup<R>,
    /** Active milliseconds used before this run, by earlier ones of the same execution. */
    private readonly activeBefore: number,
    private readonly prepare: () => readonly [Interpreter<R>, Run] | Result,
    private readonly resuming = false,
  ) {}

  /** Makes the run's runtime and driver, then runs the program until it ends or is suspended. */
  async run(options?: RunOptions): Promise<Outcome> {
    this.done.promise.catch(() => {})
    try {
      const outcome = await this.begin(options)
      this.done.resolve(outcome)
      return outcome
    } catch (error) {
      this.done.reject(error)
      throw error
    } finally {
      this.started.resolve()
    }
  }

  private begin(options: RunOptions | undefined): Promise<Outcome> {
    const prepared = this.prepare()
    if (!Array.isArray(prepared)) {
      this.finished = true
      return Promise.resolve(prepared as Result)
    }
    const [ctx, run] = prepared as readonly [Interpreter<R>, Run]
    this.ctx = ctx
    this.run_ = run
    this.driver = new Driver(ctx.vm, options?.context)
    this.driver.onHostEffect = (stop, driverSignal) => this.runHostEffect(stop, options, driverSignal)
    if (roundTrip) this.driver.checkpoint = () => this.trip()
    this.startedAt = Date.now()
    return this.execute(options?.signal)
  }

  private async runHostEffect(
    stop: { readonly opName: string; readonly arg: unknown; readonly handler: EffectHandler<unknown> },
    options: RunOptions | undefined,
    driverSignal: AbortSignal,
  ): Promise<Completion | typeof CANCELLED> {
    // Reuse the same suspend-eligibility and idempotent-replay rules as `Running.save()` so restored
    // continuations never strand live `running` host calls!
    const blocking = this.driver.blocking(false)
    if (blocking.length > 0) {
      return abrupt(
        new SuspendError({
          message: `Cannot capture continuation for host effect '${stop.opName}' while non-suspendable host calls are in progress (${blocking.map((b) => b.path).join(", ")}).`,
          running: blocking,
        }),
      )
    }
    const replayed = this.ctx.vm.calls().filter((c) => c.status === "running" && c.policy === "idempotent")
    for (const c of replayed) c.status = "queued"
    let snapshot: Snapshot
    try {
      snapshot = this.ctx.vm.capture({
        limits: {
          timeoutMs: this.setup.limits.timeoutMs ?? null,
          maxOutputBytes: this.setup.limits.maxOutputBytes ?? null,
        },
        activeMs: this.activeBefore + (Date.now() - this.startedAt),
        metadata: this.run_.metadata,
        strict: false,
      }).snapshot
    } finally {
      for (const c of replayed) c.status = "running"
    }
    // The contract for durable work in flight: a `started` durable call is saved in the continuation's state, but this
    // run keeps owning it until the handler hands the continuation on, by exporting it (`k.toBytes()`) or running it
    // (`k.resume`, `k.throw`, `k.abort`). From then on the continuation's restored runs wait on or cancel that work, and
    // this run ending does not cancel it. A handler that does neither (it returns, throws, or never runs because the run
    // was cancelled first) leaves the work to this run, whose teardown cancels it. Running the continuation hands the
    // work on only once its replacement run exists: a resume that fails first (a value that cannot cross, a snapshot
    // that does not fit this host) leaves the work with this run.
    const startedAtCapture = this.ctx.vm
      .calls()
      .filter((c) => c.status === "started")
      .map((c) => c.id)
    const driver = this.driver
    const handOver = () => driver.transferDurableCalls(startedAtCapture)

    let used = 0
    let aborted = false
    // Each shot is a restored run of the snapshot, under `runOptions`: this run's own by default, or the resuming
    // caller's (an Effect fiber's signal and services; see `runHostContinuation`).
    const shoot = (action: RestoreAction, runOptions: RunOptions | undefined): Promise<Result | undefined> => {
      if (action.kind === "abort") {
        if (aborted) return Promise.resolve(undefined)
        aborted = true
        return runRestoredHostContinuation(this.setup, snapshot, action, runOptions, handOver)
      }
      if (aborted) return Promise.reject(new TypeError(`Host continuation '${stop.opName}' has been aborted.`))
      return runRestoredHostContinuation(this.setup, snapshot, action, runOptions, () => {
        used++
        handOver()
      })
    }
    const k: HostContinuation<Promise<Result>> = {
      op: stop.opName,
      get used() {
        return used
      },
      get aborted() {
        return aborted
      },
      toBytes: () => {
        const bytes = encodeHostContinuation(keyOf(this.setup), stop.opName, snapshot)
        handOver()
        return bytes
      },
      resume: (value?: unknown) => shoot({ kind: "resume", value }, options) as Promise<Result>,
      throw: (error: unknown) => shoot({ kind: "throw", error }, options) as Promise<Result>,
      abort: async (reason?: unknown) => {
        await shoot({ kind: "abort", reason }, options)
      },
    }
    continuationShots.set(k, shoot)

    // Link both the caller's signal and the driver's timeout/cancel signal into one AbortController.
    const linked = new AbortController()
    const onAbort = () => linked.abort(driverSignal.reason ?? options?.signal?.reason)
    if (driverSignal.aborted || options?.signal?.aborted) onAbort()
    driverSignal.addEventListener("abort", onAbort, { once: true })
    options?.signal?.addEventListener("abort", onAbort, { once: true })

    const call: Call = {
      key: `${this.run_.id}:effect:${stop.opName}`,
      suspending: () => false,
      signal: linked.signal,
      context: options?.context,
    }
    try {
      // Cancelled before the handler runs: it never starts.
      if (linked.signal.aborted) return CANCELLED
      const cancelled = new Promise<typeof CANCELLED>((resolve) => {
        if (linked.signal.aborted) resolve(CANCELLED)
        else linked.signal.addEventListener("abort", () => resolve(CANCELLED), { once: true })
      })
      const raw = stop.handler.handle(stop.arg, k, call)
      let workPromise: Promise<unknown>
      if (raw instanceof HostWork) {
        // Cancelled while the handler ran: its work never starts.
        if (linked.signal.aborted) return CANCELLED
        workPromise = new Promise<unknown>((resolve, reject) => {
          const stopWork = raw.start(options?.context, (settled) => {
            if (settled.ok) resolve(settled.value)
            else reject(settled.error)
          })
          if (typeof stopWork === "function") {
            // An abort that arrived during `start` already fired: stop the work now rather than wait for one more.
            if (linked.signal.aborted) stopWork()
            else linked.signal.addEventListener("abort", () => stopWork(), { once: true })
          }
        })
      } else if (raw instanceof Promise) {
        workPromise = raw
      } else {
        return normal(raw)
      }
      const raced = await Promise.race([workPromise.then((v) => ({ done: true as const, v })), cancelled.then(() => ({ done: false as const }))])
      if (!raced.done) return CANCELLED
      return normal(raced.v)
    } catch (error) {
      if (linked.signal.aborted) return CANCELLED
      return abrupt(error)
    } finally {
      driverSignal.removeEventListener("abort", onAbort)
      options?.signal?.removeEventListener("abort", onAbort)
    }
  }

  /**
   * Saves the run's state and stops it, at once: `run` then returns the same `Suspended`. It rejects with a
   * `SuspendError`, leaving the run running, while a host call is in progress. A run that already ended gives its result.
   * Before the run has started, it waits for it.
   */
  async suspend(maxBytes: number | undefined): Promise<Outcome> {
    await this.started.promise
    if (this.finished) return this.done.promise
    const saved = this.save(maxBytes)
    if (saved instanceof SuspendError) throw saved
    this.stop(saved)
    return this.done.promise
  }

  private async execute(signal: AbortSignal | undefined): Promise<Outcome> {
    const limits = this.setup.limits
    const logged = () => {
      const logs = this.ctx.logs
      return logs.length > 0 ? { logs: [...logs] } : {}
    }
    const metadata = () => this.run_.metadata
    const failed = (error: Diagnostic): Result => ({ ok: false, error, ...logged(), metadata: metadata() })
    // Set only after copy-out so timeouts cannot report invalid values as completed.
    let returned: { value: Json; warnings: () => Array<Diagnostic> } | undefined
    const driver = this.driver

    const base = async (): Promise<Outcome | typeof CANCELLED> => {
      try {
        if (this.resuming) driver.resume()
        this.started.resolve()
        const outcome = await driver.run()
        if (outcome === CANCELLED) return CANCELLED
        if (outcome === SUSPENDED) return this.suspended!
        this.finished = true
        if (!outcome.ok) return failed(normalizeError(outcome.error))
        const result = (outcome.value as Json | undefined) ?? null
        const vm = this.ctx.vm
        returned = { value: result, warnings: () => vm.diagnostics() }
        // Host work the program left running is interrupted, not awaited.
        await driver.interrupt()
        const warnings = vm.diagnostics()
        return {
          ok: true,
          value: result,
          ...(warnings.length > 0 ? { warnings } : {}),
          ...logged(),
          metadata: metadata(),
        } satisfies Result
      } finally {
        await driver.interrupt()
      }
    }
    const timedOut = (timeoutMs: number): Outcome => {
      this.finished = true
      if (this.suspended !== undefined) return this.suspended
      if (returned === undefined) {
        return failed({ kind: "TimeoutExceeded", message: `Execution timed out after ${timeoutMs}ms.` })
      }
      // Keep the timeout warning first so truncation preserves it.
      return {
        ok: true,
        value: returned.value,
        warnings: [
          {
            kind: "TimeoutExceeded",
            message: `The program returned, but background work was still running at the ${timeoutMs}ms timeout and was interrupted. Await all started promises.`,
          },
          ...returned.warnings(),
        ],
        ...logged(),
        metadata: metadata(),
      } satisfies Result
    }

    const timeoutMs = limits.timeoutMs
    const stopped = Promise.withResolvers<"timeout" | "interrupt">()
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => stopped.resolve("timeout"), Math.max(0, timeoutMs - this.activeBefore))
    const onAbort = () => stopped.resolve("interrupt")
    if (signal?.aborted) onAbort()
    else signal?.addEventListener("abort", onAbort, { once: true })
    const running = base().then(
      (outcome) => ({ outcome }),
      (error: unknown) => ({ error }),
    )
    const first = await Promise.race([running, stopped.promise]).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    })
    if (typeof first === "string") {
      driver.cancel()
      const late = first === "timeout" ? timedOut(timeoutMs!) : undefined
      await running
      if (late === undefined) throw new Interrupted()
      return this.bound(late)
    }
    if ("error" in first) {
      if (first.error instanceof Interrupted) throw first.error
      return this.bound(failed(normalizeError(first.error)))
    }
    // Only a cancelled run gives CANCELLED, and that is the other branch.
    return this.bound(first.outcome as Outcome)
  }

  private bound(result: Outcome): Outcome {
    const maxOutputBytes = this.setup.limits.maxOutputBytes
    return result.ok === "suspended" || maxOutputBytes === undefined ? result : boundOutput(result, maxOutputBytes)
  }

  // Suspends the run once its state is saved: the driver stops.
  private stop(saved: Suspended): void {
    this.finished = true
    this.suspended = saved
    this.driver.detach()
  }

  /**
   * Saves the run's state, with no effect on the run: the calls that block a suspend, or the state as it is now. The
   * program shares this thread with the caller, so it is at a step boundary.
   */
  private save(maxBytes: number | undefined): Suspended | SuspendError {
    const vm = this.ctx.vm
    const running = this.driver.blocking()
    if (running.length > 0) {
      return new SuspendError({
        message: `The run can't be suspended while ${running.map((call) => call.path).join(", ")} ${running.length === 1 ? "is" : "are"} running.`,
        running,
      })
    }
    // Idempotent calls in flight are saved as queued so they run again on resume under the same key.
    const idempotent = vm.calls().filter((call) => call.status === "running")
    for (const call of idempotent) call.status = "queued"
    const restoreRunning = () => {
      for (const call of idempotent) call.status = "running"
    }
    const limits = this.setup.limits
    const saved = attempt(() =>
      vm.capture({
        limits: { timeoutMs: limits.timeoutMs ?? null, maxOutputBytes: limits.maxOutputBytes ?? null },
        activeMs: this.activeBefore + Date.now() - this.startedAt,
        metadata: this.run_.metadata,
        strict: false,
      }),
    )
    if (!saved.ok) {
      restoreRunning()
      const error = saved.error
      return new SuspendError({
        message: `The run's state couldn't be saved: ${error instanceof Error ? error.message : String(error)}`,
        running: [],
      })
    }
    const snapshot = saved.value.snapshot
    if (maxBytes !== undefined) {
      const size = toBytes(snapshot).byteLength
      if (size > maxBytes) {
        restoreRunning()
        return new SuspendError({
          message: `The run's state takes ${size} bytes, more than the ${maxBytes}-byte limit, so it couldn't be suspended.`,
          running: [],
        })
      }
    }
    return { ok: "suspended", state: snapshot }
  }

  // The round-trip test mode's checkpoint: saves the state to bytes and continues in a brand-new runtime, made with
  // the run's metadata as it would be on resume. States that hold live host values (a call waiting on what its host
  // function returned, a function a host function without `snapshot` hooks returned) can't round-trip, so they are
  // skipped; a value with no data form anywhere else is a codec gap and fails the run.
  private trip(): void {
    const driver = this.driver
    if (this.trips >= ROUND_TRIP_MAX) {
      this.ctx.vm.tripEvery = 0
      return
    }
    if (this.skip > 0) {
      this.skip--
      return
    }
    if (driver.holdsHostValues) return
    this.trips++
    const attempted = attempt(() => this.ctx.vm.capture({ metadata: this.run_.metadata, strict: true }))
    // A host function's `snapshot` hooks may refuse to save a value, which fails a suspend, not the run.
    if (!attempted.ok) {
      const error = attempted.error
      if (error instanceof SnapshotError && error.message.startsWith("The host function ")) return
      throw error
    }
    const saved = attempted.value
    const bytes = toBytes(saved.snapshot)
    this.skip = Math.floor(saved.snapshot.records.length / 200 + bytes.byteLength / 100_000)
    if (saved.lost.length > 0) return
    const restored = fromBytes(bytes)
    const run = { id: this.run_.id, metadata: header(restored).metadata }
    const fresh = instantiate(this.setup, run)
    restoreInto(restored, fresh.vm)
    this.ctx = fresh
    this.run_ = run
    driver.vm = fresh.vm
  }
}

const attempt = <A>(run: () => A): { ok: true; value: A } | { ok: false; error: unknown } => {
  try {
    return { ok: true, value: run() }
  } catch (error) {
    return { ok: false, error }
  }
}

export const parseProgram = (
  code: string,
): { ok: true; program: Program; source: Source } | { ok: false; error: Diagnostic } => {
  try {
    const program = parse(code, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      // Imports bind globals by module name; scripts keep sloppy-mode semantics, which module source would make strict.
      allowImportExportEverywhere: true,
      locations: true,
    })
    const exported = program.body.find((statement) => statement.type.startsWith("Export"))
    if (exported) {
      const location = sourceLocation(exported)
      return {
        ok: false,
        error: {
          kind: "ParseError",
          message: `SyntaxError: Exports aren't available. Return the result instead.${formatLocation(location)}`,
          location,
        },
      }
    }
    return { ok: true, program, source: new Source("main", code, program) }
  } catch (error) {
    // Only acorn's own syntax errors become a located ParseError; anything else keeps the generic failure path.
    if (!(error instanceof SyntaxError) || !isAcornError(error)) throw error
    return { ok: false, error: parseDiagnostic(error) }
  }
}

// Acorn appends ` (line:column)` to its messages; its lines are 1-based and its columns 0-based.
type AcornError = { readonly message: string; readonly loc: { readonly line: number; readonly column: number } }

const isAcornError = (error: SyntaxError): error is SyntaxError & AcornError => {
  const loc: unknown = (error as { loc?: unknown }).loc
  return (
    typeof loc === "object" &&
    loc !== null &&
    typeof (loc as { line?: unknown }).line === "number" &&
    typeof (loc as { column?: unknown }).column === "number"
  )
}

const parseDiagnostic = (error: AcornError): Diagnostic => {
  const location = { line: error.loc.line, column: error.loc.column + 1 }
  const reason = error.message.replace(/ \(\d+:\d+\)$/, "")
  const feature = reason === "Unexpected character '@'"
    ? "Decorators are not supported."
    : /^Private field '#/.test(reason)
      ? "Private class members (#name) are not supported. Use a regular property instead."
      : undefined
  const text = feature ?? `${reason.endsWith(".") ? reason : `${reason}.`} Code must be plain JavaScript written as a program body.`
  return { kind: "ParseError", message: `SyntaxError: ${text}${formatLocation(location)}`, location }
}

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength

// Drop a replacement character produced by truncating inside a UTF-8 sequence.
const utf8Truncate = (value: string, maxBytes: number): string => {
  const bytes = new TextEncoder().encode(value)
  if (bytes.byteLength <= maxBytes) return value
  const text = new TextDecoder("utf-8").decode(bytes.slice(0, Math.max(0, maxBytes)))
  return text.endsWith("\uFFFD") ? text.slice(0, -1) : text
}

// The longest prefix of `items` whose sizes add up to at most `budget` bytes.
const fitting = <T>(items: ReadonlyArray<T>, budget: number, size: (item: T) => number): Array<T> => {
  const kept: Array<T> = []
  let used = 0
  for (const item of items) {
    used += size(item)
    if (used > budget) break
    kept.push(item)
  }
  return kept
}

// Warnings have a separate budget so result data cannot starve diagnostics.
const boundOutput = (result: Result, maxOutputBytes: number): Result => {
  const serialized = result.ok ? (JSON.stringify(result.value) ?? "null") : ""
  const valueBytes = result.ok ? utf8ByteLength(serialized) : 0
  const valueTruncated = valueBytes > maxOutputBytes

  const warnings = result.ok ? (result.warnings ?? []) : []
  const keptWarnings = fitting(warnings, maxOutputBytes, (warning) => utf8ByteLength(JSON.stringify(warning)) + 1)
  const warningsCut = keptWarnings.length < warnings.length
  if (warningsCut) {
    keptWarnings.push({
      kind: "Truncated",
      message: `${warnings.length - keptWarnings.length} additional warnings omitted by the output limit.`,
    })
  }

  const logs = result.logs ?? []
  const logBudget = Math.max(0, maxOutputBytes - Math.min(valueBytes, maxOutputBytes))
  const kept = fitting(logs, logBudget, (line) => utf8ByteLength(line) + 1)
  const logsCut = kept.length < logs.length
  if (logsCut) kept.push(`[logs truncated: showing ${kept.length} of ${logs.length} lines]`)

  if (!valueTruncated && !warningsCut && !logsCut) return result
  const warningsPart = keptWarnings.length > 0 ? { warnings: keptWarnings } : {}
  const logsPart = kept.length > 0 ? { logs: kept } : {}
  if (!result.ok) return { ok: false, error: result.error, ...logsPart, truncated: true, metadata: result.metadata }
  // A cut-short value is a string, not the program's result type: `valueTruncated` says so.
  if (!valueTruncated) {
    return { ok: true, value: result.value, ...warningsPart, ...logsPart, truncated: true, metadata: result.metadata }
  }
  const notice = `${utf8Truncate(serialized, maxOutputBytes)} [result truncated: ${valueBytes} bytes exceeds the ${maxOutputBytes}-byte output limit; return a smaller value]`
  return { ok: true, value: notice, valueTruncated: true, ...warningsPart, ...logsPart, truncated: true, metadata: result.metadata }
}
