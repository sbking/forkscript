import { Parser, type Program } from "acorn"
import { fromJson, type Json } from "../data.js"
import type { CaptureOptions } from "../snapshot.js"
import {
  type Call,
  DurableFn,
  EffectHandler,
  type HostContinuation,
  HostWork,
  Interrupted,
} from "./contract.js"
import { fromBytes, type Header, header, type Snapshot, SnapshotError, toBytes } from "../snapshot/snapshot.js"
import { normalizeError } from "./errors.js"
import { globalObjectNameProblem } from "./options.js"
import { hostGlobals, instanceOf, isPromise, promiseThen } from "./extensions.js"
import { createBuiltins } from "./intrinsics.js"
import { type AttachOptions, Interpreter } from "./interpreter.js"
import { isPlainObject, type Value } from "./objects.js"
import { type Diagnostic, formatLocation, sourceLocation, typeError } from "./model.js"
import { blockingCalls, CANCELLED, Driver, FINISHING, SUSPENDED } from "./driver.js"
import { DEFAULT_VALUE_DEPTH, fitsBigIntSize } from "./limits.js"
import { abrupt, type Completion, Interruption } from "./signals.js"
import { Source } from "./source.js"
import { compileCodes, type Vm } from "../vm.js"
import { Op } from "../opcodes.js"
import type { Code } from "../code.js"
import type { CompileOptions, ProgramOptions, Translate } from "./options.js"
import { continuationKeyBytes } from "./seal.js"
import {
  continuationShots,
  encodeHostContinuation,
  type RestoreAction,
  runRestoredHostContinuation,
  wrapHostEffect,
} from "./host-continuations.js"
import type { PrivateBindings } from "./guest-function.js"
import { parseTypeScriptProgram, tsPlugin } from "../compiler/typescript.js"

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
  // The run while it runs; once it ended, only its outcome, so a kept handle holds nothing a later run uses.
  let current: Running<R> | undefined
  let ended: Promise<Outcome> | undefined
  const started = Promise.withResolvers<void>()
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
      current = running.value
      started.resolve()
      const outcome = current.run(options)
      outcome.catch(() => {})
      try {
        return await outcome
      } finally {
        ended = outcome
        current = undefined
      }
    },
    suspend: (maxBytes?: number): Promise<Outcome> => {
      checkMaxBytes(maxBytes)
      return started.promise.then(() => current?.suspend(maxBytes) ?? ended!)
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
      /** Under `translate: { functions: "mark" }`, it also holds `Host.functionMarker` where each function was. */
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
  readonly maxLiveObjects?: number | undefined
  readonly maxValueDepth?: number | undefined
}

type Globals<R> = (ctx: Interpreter<R>) => ReadonlyArray<readonly [string, Value]>

/** How a runtime runs programs: its limits and host globals, shared by every run it starts. */
export type Setup<R> = {
  readonly deterministic?: { readonly nowMs: number; readonly seed: bigint } | undefined
  readonly limits: Limits
  readonly translate?: Required<Translate> | undefined
  /** Turns what a plain host function (one inside a result, or among the globals) returned into a value, a Promise or `HostWork`. */
  readonly adapt?: ((value: unknown, call: Call) => unknown) | undefined
  /** Each run's host globals (see `Host`): made when it starts, and again for a restored run. */
  readonly globals?: ((run: Run) => Readonly<Record<string, unknown>>) | undefined
  /** Each run's host effect handlers, invoked for unhandled guest `Fx.perform(...)` calls. */
  readonly fx?: ((run: Run) => Readonly<Record<string, unknown>>) | undefined
  /** Module names that load a global, beyond its own name; see `Runtime.Options`. */
  readonly modules?: Readonly<Record<string, string>> | undefined
  /** Globals made as program values (a test harness), made again the same way for a restored run. */
  readonly programGlobals?: Globals<R> | undefined
  /**
   * Runtimes whose built-ins no run changed, waiting for the next run of this runtime (see
   * `Options.reuse`); absent when every run makes its own.
   */
  readonly idle?: Array<Interpreter<unknown>> | undefined
  /** The runtime's global object (see `Options.globalObject`): its name, what it starts with, and `"create"`. */
  readonly globalObject?:
    | { readonly name: string; readonly properties: Readonly<Record<string, Json>>; readonly create: boolean }
    | undefined
  /** Default erasable TypeScript mode for programs and sessions created from this runtime. */
  readonly typescript: boolean
  /** The secret sealing this runtime's continuation bytes (see `Options.continuationKey`); random when absent. */
  readonly continuationKey?: Uint8Array | undefined
}

// A setup made without a key (an internal harness) gets one random key for its lifetime.
const generatedKeys = new WeakMap<object, Uint8Array>()
/** @internal The runtime's continuation key (see `Setup.continuationKey`). */
export const keyOf = <R>(setup: Setup<R>): Uint8Array => {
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
export class Script {
  /** @internal */
  constructor(
    /** The program's source. */
    readonly code: string,
    /** @internal */
    readonly source: Source,
    /** @internal */
    readonly codes: ReadonlyArray<Code> | RangeError,
  ) {}

  /**
   * The program's syntax tree, as `parseProgram` gives it. Every run of the script and the compile cache share it, so
   * read it and don't change it.
   */
  get ast(): Program {
    return this.source.program
  }

  /** Whether this script was compiled in erasable TypeScript mode. */
  get typescript(): boolean {
    return this.source.typescript
  }

  #globals: ReadonlyArray<string> | undefined

  /**
   * The global names the program reads or assigns, sorted: every name it uses without declaring it anywhere, such as a
   * host global, a built-in (`console`, `undefined`) or a name no run will have. A name only read by `typeof` is
   * left out, since that never fails. Worked out from the bytecode the first time it is read.
   */
  get globals(): ReadonlyArray<string> {
    if (this.#globals !== undefined) return this.#globals
    if (this.codes instanceof RangeError) throw this.codes
    const names = new Set<string>()
    for (const code of this.codes) {
      const words = code.code
      for (let pc = 0; pc < words.length; pc++) {
        const w = words[pc]!
        // Operand a: 0 reads, 1 is `typeof`, 2 assigns.
        if ((w & 0xff) !== Op.GET_GLOBAL || ((w >>> 8) & 0xff) === 1) continue
        const prefix = pc > 0 && (words[pc - 1]! & 0xff) === Op.EXTRA ? words[pc - 1]! : 0
        names.add(code.consts[((prefix >>> 16) << 16) | (w >>> 16)] as string)
      }
    }
    this.#globals = [...names].sort()
    return this.#globals
  }
}

/**
 * Parses and compiles a program, or gives the diagnostic its run would fail with before running anything: an empty
 * program or a syntax error. Unsupported syntax still fails where it runs, as from source.
 */
export const compileProgram = (
  code: string,
  options?: CompileOptions,
): { readonly ok: true; readonly value: Script } | { readonly ok: false; readonly error: Diagnostic } => {
  if (code.trim().length === 0) return { ok: false, error: { kind: "ParseError", message: "Code cannot be empty." } }
  const typescript = options?.typescript === true
  const key = (typescript ? "ts:" : "js:") + code
  const known = compiledTexts.get(key)
  if (known !== undefined) {
    compiledTexts.delete(key)
    compiledTexts.set(key, known)
    return { ok: true, value: known }
  }
  const parsed = parseSource(code, "main", typescript)
  if (!parsed.ok) return parsed
  const script = new Script(code, parsed.source, compileCodes(parsed.source))
  // A RangeError (a program nested deeper than the host stack allowed this time) is never kept: another try may compile.
  if (code.length <= MAX_COMPILED_TEXT && !(script.codes instanceof RangeError)) {
    if (compiledTexts.size >= MAX_COMPILED_TEXTS) compiledTexts.delete(compiledTexts.keys().next().value!)
    compiledTexts.set(key, script)
  }
  return { ok: true, value: script }
}

// Programs compiled recently, by text, most recent last: the one cache of program sources, used by runs and restores.
// A `Script` is never changed, so runs of the same text share its parse and bytecode, as runs of one
// `runtime.compile` result do.
const compiledTexts = new Map<string, Script>()
const MAX_COMPILED_TEXTS = 64
const MAX_COMPILED_TEXT = 100_000

// Only the guest-function wrapper can supply private bindings. Never forward caller-owned option bags here.
type StartProgramOptions = ProgramOptions & { readonly privates?: PrivateBindings | undefined }

/** Project the public keys even for plain JavaScript callers and structurally wider option types. */
export const publicProgramOptions = ({ bindings, runId, typescript }: ProgramOptions = {}): ProgramOptions =>
  ({ bindings, runId, typescript })

/** A program ready to run on the VM: nothing runs until `run`. */
export const startProgram = <R>(
  setup: Setup<R>,
  code: string | Script,
  options: StartProgramOptions = {},
): Running<R> =>
  new Running(setup, 0, () => {
    const { bindings, runId = crypto.randomUUID(), typescript, privates } = options
    const compiled =
      typeof code === "string"
        ? compileProgram(code, { typescript: typescript ?? setup.typescript ?? false })
        : { ok: true as const, value: code }
    if (!compiled.ok) return { ok: false, error: compiled.error, metadata: null }
    const run: Run = { id: runId, metadata: null }
    const runtime = acquire(setup, run, { bindings, privates })
    if (setup.globalObject !== undefined) bindGlobalObject(runtime, setup.globalObject)
    runtime.vm.hosts.runId = runId
    runtime.vm.start(compiled.value.source, compiled.value.codes)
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
      if (saw.session !== undefined) {
        throw new SnapshotError(
          saw.session.suspended
            ? "This state is a suspended session cell; resume it with runtime.experimental.resume()."
            : "This state is a session snapshot; restore it with runtime.experimental.restore().",
        )
      }
      const resumed: Setup<R> = {
        ...setup,
        continuationKey: keyOf(setup),
        limits: {
          timeoutMs: saw.limits.timeoutMs ?? undefined,
          maxOutputBytes: saw.limits.maxOutputBytes ?? undefined,
          maxLiveObjects: saw.limits.maxLiveObjects,
          maxValueDepth: saw.limits.maxValueDepth,
        },
        globalObject: savedGlobalObject(setup, saw),
      }
      const run: Run = { id: saw.runId, metadata: saw.metadata }
      const hostNames = new Set<string>()
      const fresh = instantiate(resumed, run, { hostNames })
      const snapshot = restoreInto(state, fresh.vm)
      checkDurableCalls(fresh)
      if (resumed.globalObject !== undefined) {
        resumeGlobalObject(fresh, resumed.globalObject, hostNames, saw.globalObject !== undefined)
      }
      return new Running(resumed, snapshot.header.budget.activeMs, () => [fresh, run] as const, true)
  } catch (error) {
    throw error instanceof SnapshotError ? error : new SnapshotError(String(error))
  }
}

/**
 * The global object a restored state runs with: the one it was saved with, which the restoring runtime's own option
 * must match in name and `undeclaredAssignment`, or the runtime's own when it was saved without one.
 */
export const savedGlobalObject = <R>(setup: Setup<R>, saw: Header): Setup<R>["globalObject"] => {
  const saved = saw.globalObject
  const option = setup.globalObject
  if (saved === undefined) return option
  const problem = globalObjectNameProblem(saved.name)
  if (problem !== undefined) throw new SnapshotError(`This state's ${problem}`)
  if (option === undefined) return { name: saved.name, properties: {}, create: saved.undeclaredAssignment === "create" }
  const assignment = option.create ? "create" : "throw"
  if (option.name !== saved.name || assignment !== saved.undeclaredAssignment) {
    throw new SnapshotError(
      `This state was saved with globalObject { name: '${saved.name}', undeclaredAssignment: '${saved.undeclaredAssignment}' }, ` +
        `but this runtime's is { name: '${option.name}', undeclaredAssignment: '${assignment}' }.`,
    )
  }
  return option
}

/** Verifies every in-flight `started` durable call still resolves to a durable function on `ctx`. */
export const checkDurableCalls = (ctx: Interpreter<unknown>): void => {
  for (const call of ctx.vm.calls()) {
    if (call.status !== "started") continue
    if (call.path === undefined || !(ctx.hosts?.resolve(call.path) instanceof DurableFn)) {
      throw new SnapshotError(
        `The pending durable call ${call.key} (${call.label}) cannot resume because that function is no longer a durable function in this runtime.`,
      )
    }
  }
}

// A saved source comes from the same cache as a program's, so runs restored from the same program share its parse.
export const restoreInto = (saved: unknown, vm: Vm): Snapshot =>
  vm.restore(saved, {
    parse: (code, _id, typescript) => {
      const compiled = compileProgram(code, { typescript })
      if (!compiled.ok) throw new SnapshotError(`A saved source no longer parses: ${compiled.error.message}`)
      return compiled.value.source
    },
    interruption: () => new Interruption(),
  })

type InstanceOptions = Pick<StartProgramOptions, "bindings" | "privates"> & {
  readonly cell?: boolean
  readonly hostNames?: Set<string>
}

// A new runtime for a run: intrinsics, the host globals, the program's bindings, and its VM.
export const instantiate = <R>(setup: Setup<R>, run: Run, options: InstanceOptions = {}): Interpreter<R> => {
  const ctx = new Interpreter<R>({ builtins: createBuiltins(), ...runOptions(setup, run, options) })
  if (roundTrip && !options.cell) ctx.vm.tripEvery = ROUND_TRIP_TICKS
  ctx.vm.valueDepth = setup.limits.maxValueDepth ?? DEFAULT_VALUE_DEPTH
  ctx.vm.markFunctions = setup.translate?.functions === "mark"
  ctx.vm.globalObject = setup.globalObject
  return ctx
}

/**
 * A resumed run's global object: the one it was saved with, which must still be a plain object no host global shadows,
 * or a new one when it was saved without one (by a runtime without `globalObject`, or a version before it), as a new
 * run would get. The program never saw one then, so it can't depend on its contents. A state whose header names the
 * global object (`inHeader`) must have that binding.
 */
export const resumeGlobalObject = <R>(
  ctx: Interpreter<R>,
  option: NonNullable<Setup<R>["globalObject"]>,
  hostNames: ReadonlySet<string>,
  inHeader: boolean,
): void => {
  if (hostNames.has(option.name)) {
    throw new SnapshotError(`globalObject.name '${option.name}' is already a global: a host global.`)
  }
  const saved = ctx.globalScope.get(option.name)
  if (saved === undefined && inHeader) throw missingGlobalObject(option.name)
  if (saved === undefined) return bindGlobalObject(ctx, option)
  if (!isPlainObject(saved.value)) {
    throw new SnapshotError(`The run's '${option.name}' binding can't be the global object: it isn't a plain object.`)
  }
}

/** A state whose header names a global object it has no binding for. */
export const missingGlobalObject = (name: string) =>
  new SnapshotError(`This state was saved with the global object '${name}', but has no binding of that name.`)

/** A new run's global object, bound beside its host globals, which it may not shadow. */
const bindGlobalObject = <R>(ctx: Interpreter<R>, option: NonNullable<Setup<R>["globalObject"]>): void => {
  if (ctx.globalScope.has(option.name)) {
    throw new RangeError(`globalObject.name '${option.name}' is already a global: a host global or a binding.`)
  }
  ctx.globalScope.set(option.name, { value: fromJson(ctx, option.properties) })
}

// What binds a runtime to one run: the host globals and host effects made for it, its module names, its bindings,
// `runtime.run`'s private bindings and the continuation key. Made for each run, so nothing in it outlives the run.
const runOptions = <R>(
  setup: Setup<R>,
  run: Run,
  { bindings, privates, hostNames }: InstanceOptions,
): AttachOptions<R> => {
  // Filled while the globals are made (`attach` reads both after `globals`).
  const effectValues: Array<readonly [string, Value]> = []
  const effectHandlers: Array<readonly [string, EffectHandler<unknown>]> = []
  return {
    maxLiveObjects: setup.limits.maxLiveObjects,
    deterministic: setup.deterministic,
    modules: setup.modules,
    globals: (ctx) => {
      const programGlobals = setup.programGlobals?.(ctx) ?? []
      const userGlobals = setup.globals?.(run)
      const userEffects = setup.fx?.(run)
      if (hostNames !== undefined) for (const [name] of programGlobals) hostNames.add(name)
      if (userGlobals === undefined && userEffects === undefined) return [...programGlobals]
      // Full `Host.fx` handlers stop the VM with their continuation; every other effect is a tail-resumptive
      // comodel, a blocking host call converted along with the globals (and kept apart from them).
      const tailEffects: Record<string, unknown> = Object.create(null)
      for (const [name, handler] of Object.entries(userEffects ?? {})) {
        if (instanceOf(handler, EffectHandler)) effectHandlers.push([name, handler])
        else tailEffects[name] = wrapHostEffect(handler, setup.adapt)
      }
      const converted = hostGlobals(
        ctx,
        userGlobals ?? {},
        setup.translate,
        setup.adapt,
        setup.limits.maxValueDepth,
        tailEffects,
      )
      effectValues.push(...converted.effects)
      if (hostNames !== undefined) for (const [name] of converted) hostNames.add(name)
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
  }
}

/**
 * A runtime for a new run: one an earlier run of this runtime left clean (see `release`), bound to this run, or a new
 * one. Nothing of the earlier run is left in it: `reset` dropped its state, and its built-ins are as made.
 */
const acquire = <R>(setup: Setup<R>, run: Run, options: InstanceOptions): Interpreter<R> => {
  const ctx = idleOf(setup)?.pop() as Interpreter<R> | undefined
  if (ctx === undefined) return instantiate(setup, run, options)
  ctx.attach(runOptions(setup, run, options))
  if (roundTrip) ctx.vm.tripEvery = ROUND_TRIP_TICKS
  ctx.vm.valueDepth = setup.limits.maxValueDepth ?? DEFAULT_VALUE_DEPTH
  ctx.vm.markFunctions = setup.translate?.functions === "mark"
  ctx.vm.globalObject = setup.globalObject
  return ctx
}

// Idle interpreters a runtime keeps; runs in flight past this many make their own and drop them after.
const MAX_IDLE = 8

/**
 * Hands a run's runtime to the next run when its built-ins are as made, after dropping the run's own state. The caller
 * checks that the run may hand it on at all (see `Running.execute`).
 */
const release = <R>(setup: Setup<R>, ctx: Interpreter<R>): void => {
  const idle = idleOf(setup)
  if (idle === undefined || idle.length >= MAX_IDLE || !ctx.clean) return
  ctx.reset()
  reuseRule.released?.(ctx as Interpreter<unknown>)
  idle.push(ctx as Interpreter<unknown>)
}

/**
 * The test suite's reuse mode: with `shared`, every runtime that reuses built-ins takes them from one list, so each
 * test runs on built-ins earlier tests used; `released` sees each runtime handed on. Internal: only tests set them.
 */
export const reuseRule: {
  shared: Array<Interpreter<unknown>> | undefined
  released?: ((ctx: Interpreter<unknown>) => void) | undefined
} = { shared: undefined }

const idleOf = <R>(setup: Setup<R>) => (setup.idle === undefined ? undefined : (reuseRule.shared ?? setup.idle))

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
  // Set once the body returned or failed with no host call in flight: only then may the run hand its runtime on.
  private settled = false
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
    this.driver.onHostEffect = (stop, driverSignal, key) => this.runHostEffect(stop, options, driverSignal, key)
    if (roundTrip) this.driver.checkpoint = () => this.trip()
    this.startedAt = Date.now()
    return this.execute(options?.signal)
  }

  private async runHostEffect(
    stop: { readonly opName: string; readonly arg: unknown; readonly handler: EffectHandler<unknown> },
    options: RunOptions | undefined,
    driverSignal: AbortSignal,
    key: string,
  ): Promise<Completion | typeof CANCELLED | typeof FINISHING> {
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
      const limits = this.setup.limits
      const captured = this.ctx.vm.capture({
        limits: {
          timeoutMs: limits.timeoutMs ?? null,
          maxOutputBytes: limits.maxOutputBytes ?? null,
          ...(limits.maxLiveObjects === undefined ? {} : { maxLiveObjects: limits.maxLiveObjects }),
          ...(limits.maxValueDepth === undefined ? {} : { maxValueDepth: limits.maxValueDepth }),
        },
        activeMs: this.activeBefore + (Date.now() - this.startedAt),
        metadata: this.run_.metadata,
        strict: false,
      })
      if (captured.blocking.length > 0) {
        // The handler never acquired this continuation. Throw at the original perform so guest cleanup
        // and catches still run, and the original driver keeps every durable call it started.
        const labels = [...new Set(captured.blocking)].join(", ")
        this.ctx.vm.throwFromHost(
          typeError(`Cannot capture continuation for '${stop.opName}' while it holds a response from ${labels} whose body is still live.`),
        )
        return FINISHING
      }
      snapshot = captured.snapshot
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
      key,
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
      if (instanceOf(raw, HostWork)) {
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
      } else if (isPromise(raw)) {
        workPromise = new Promise((resolve, reject) => promiseThen.call(raw, resolve, reject))
      } else {
        return this.finishHostEffect(raw)
      }
      const raced = await Promise.race([workPromise.then((v) => ({ done: true as const, v })), cancelled.then(() => ({ done: false as const }))])
      if (!raced.done) return CANCELLED
      return this.finishHostEffect(raced.v)
    } catch (error) {
      if (linked.signal.aborted) return CANCELLED
      return abrupt(error)
    } finally {
      driverSignal.removeEventListener("abort", onAbort)
      options?.signal?.removeEventListener("abort", onAbort)
    }
  }

  /**
   * The run's result when a `Host.fx` handler answers it instead of resuming the program: the value crosses into the
   * program as a host call's result does, then the VM copies it out as a returned value (`Vm.finishFromHostEffect`),
   * within `limits.maxValueDepth`, so the result is the run's own copy, never the host's object.
   */
  private finishHostEffect(raw: unknown): Completion | typeof FINISHING {
    let value: Value
    try {
      value = this.ctx.hosts!.fromHost(raw, "effect handler", undefined)
    } catch (error) {
      return abrupt(error)
    }
    return this.ctx.vm.finishFromHostEffect(value) ?? FINISHING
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
        // Read before the run's host work is interrupted below.
        this.settled = driver.idle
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
      if (timer !== undefined) clearTimeout(timer)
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
      if (first.error instanceof Interrupted || first.error instanceof SnapshotError) throw first.error
      return this.bound(failed(normalizeError(first.error)))
    }
    // Only a cancelled run gives CANCELLED, and that is the other branch.
    const outcome = first.outcome as Outcome
    // A run that was stopped, suspended, restored, is a session cell, or left host work running keeps its runtime.
    if (outcome.ok !== "suspended" && this.settled && !this.resuming && this.trips === 0) {
      release(this.setup, this.ctx)
    }
    return this.bound(outcome)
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

  private save(maxBytes: number | undefined): Suspended | SuspendError {
    return captureSuspended(this.ctx.vm, this.setup.limits, {
      label: "run",
      running: this.driver.blocking(),
      activeMs: this.activeBefore + Date.now() - this.startedAt,
      metadata: this.run_.metadata,
      maxBytes,
    })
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
  options?: CompileOptions,
): { ok: true; program: Program; source: Source } | { ok: false; error: Diagnostic } =>
  parseSource(code, "main", options?.typescript === true)

/** @internal Parses a program or session cell source under `sourceId`. */
export const parseSource = (
  code: string,
  sourceId = "main",
  typescript = false,
): { ok: true; program: Program; source: Source } | { ok: false; error: Diagnostic } => {
  const parseOptions = {
    ecmaVersion: "latest" as const,
    sourceType: "script" as const,
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    // Imports bind globals by module name; scripts keep sloppy-mode semantics, which module source would make strict.
    allowImportExportEverywhere: true,
    locations: true,
  }
  try {
    let program: Program
    if (typescript) {
      const parsed = parseTypeScriptProgram(code, parseOptions, getTsBigIntLimitParser())
      if (!parsed.ok) return parsed
      program = parsed.program
    } else {
      program = BigIntLimitParser.parse(code, parseOptions)
    }
    const exported = program.body.find((statement) => statement.type.startsWith("Export"))
    if (exported) {
      const location = sourceLocation(exported)
      return {
        ok: false,
        error: {
          kind: "ParseError",
          message: `SyntaxError: Exports aren't available. Return the result instead.${formatLocation(location)}${codeFrame(code, location)}`,
          location,
        },
      }
    }
    return { ok: true, program, source: new Source(sourceId, code, program, typescript) }
  } catch (error) {
    // Only acorn's own syntax errors become a located ParseError; anything else keeps the generic failure path.
    if (!(error instanceof SyntaxError) || !isAcornError(error)) throw error
    return { ok: false, error: parseDiagnostic(error, code) }
  }
}

const BIGINT_TOO_LARGE = "Maximum BigInt size exceeded"

// Acorn makes a BigInt literal's value with the engine's BigInt(), which V8 allows far past the limit and Firefox and
// Safari refuse with their own RangeError. Either way a literal past the limit fails to parse, at its start.
type Tokenizer = { pos: number; value: unknown; raise(pos: number, message: string): never }
type ReadNumber = (this: Tokenizer, arg: number | boolean) => void
const BigIntLimitParser = Parser.extend((Base) => {
  const Limited = class extends Base {}
  const tokenizer = Limited.prototype as unknown as Record<"readNumber" | "readRadixNumber", ReadNumber>
  for (const name of ["readNumber", "readRadixNumber"] as const) {
    const read = tokenizer[name]
    tokenizer[name] = function (arg) {
      const start = this.pos
      try {
        read.call(this, arg)
      } catch (error) {
        if (error instanceof RangeError) this.raise(start, BIGINT_TOO_LARGE)
        throw error
      }
      if (typeof this.value === "bigint" && !fitsBigIntSize(this.value)) this.raise(start, BIGINT_TOO_LARGE)
    }
  }
  return Limited
})

let tsBigIntLimitParser: typeof Parser | undefined
const getTsBigIntLimitParser = (): typeof Parser => (tsBigIntLimitParser ??= BigIntLimitParser.extend(tsPlugin))

// Acorn appends ` (line:column)` to its messages; its lines are 1-based and its columns 0-based. `pos` is the offset, in
// UTF-16 units, it stopped at.
type AcornError = {
  readonly message: string
  readonly pos: number
  readonly loc: { readonly line: number; readonly column: number }
}

const isAcornError = (error: SyntaxError): error is SyntaxError & AcornError => {
  const loc: unknown = (error as { loc?: unknown }).loc
  return (
    typeof loc === "object" &&
    loc !== null &&
    typeof (loc as { line?: unknown }).line === "number" &&
    typeof (loc as { column?: unknown }).column === "number"
  )
}

const parseDiagnostic = (error: AcornError, code: string): Diagnostic => {
  const location = { line: error.loc.line, column: error.loc.column + 1 }
  const where = `${formatLocation(location)}${codeFrame(code, location)}`
  const acornReason = error.message.replace(/ \(\d+:\d+\)$/, "")
  if (acornReason === BIGINT_TOO_LARGE) return { kind: "ParseError", message: `RangeError: ${acornReason}${where}`, location }
  const reason = acornReason === "Unexpected token" ? unexpectedToken(code, error.pos) : acornReason
  const feature = reason === "Unexpected character '@'"
    ? "Decorators are not supported."
    : /^Private field '#/.test(reason)
      ? "Private class members (#name) are not supported. Use a regular property instead."
      : undefined
  const text = feature ?? `${reason.endsWith(".") ? reason : `${reason}.`} Code must be plain JavaScript written as a program body.`
  return { kind: "ParseError", message: `SyntaxError: ${text}${where}`, location }
}

// Names what acorn found unexpected at `pos` the way V8 does, so a reader can tell which token it means.
const unexpectedToken = (code: string, pos: number): string => {
  if (pos >= code.length) return "Unexpected end of input"
  const char = code[pos]!
  if (char === '"' || char === "'") return "Unexpected string"
  if (char === "`") return "Unexpected template string"
  if (/[0-9]|\.[0-9]/y.test(code.slice(pos, pos + 2))) return "Unexpected number"
  const word = /[\p{Alphabetic}$_][\p{Alphabetic}\p{N}$_]*/uy
  word.lastIndex = pos
  const name = word.exec(code)?.[0]
  if (name !== undefined) return KEYWORDS.has(name) ? `Unexpected token '${name}'` : `Unexpected identifier '${name}'`
  const punctuator = PUNCTUATORS.find((candidate) => code.startsWith(candidate, pos))
  return punctuator === undefined ? "Unexpected token" : `Unexpected token '${punctuator}'`
}

const KEYWORDS = new Set(
  (
    "break case catch class const continue debugger default delete do else export extends false finally for function if " +
    "import in instanceof new null return super switch this throw true try typeof var void while with"
  ).split(" "),
)

// Longest first, so the first match is the longest.
const PUNCTUATORS = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&",
  "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
  ..."{}()[];,<>+-*/%&|^!~?:=.#",
]

const FRAME_WIDTH = 120

// The source around a parse error, as Babel shows it: the line before, the error's line and a caret under its column.
// A long line shows the 120 UTF-16 units around the column, and the line before only when it starts at its start.
const codeFrame = (code: string, location: { readonly line: number; readonly column: number }): string => {
  const lines = code.split(/\r\n?|[\n\u2028\u2029]/)
  const text = lines[location.line - 1] ?? ""
  const window = text.length > FRAME_WIDTH ? frameWindow(text, location.column - 1) : { start: 0, end: text.length }
  const shown = `${window.start > 0 ? "…" : ""}${text.slice(window.start, window.end)}${window.end < text.length ? "…" : ""}`
  const caret = Math.min(location.column - 1 - window.start + (window.start > 0 ? 1 : 0), shown.length)
  const width = String(location.line).length
  const gutter = (line: number) => String(line).padStart(width)
  const previous =
    location.line > 1 && window.start === 0 ? `  ${gutter(location.line - 1)} | ${clip(lines[location.line - 2]!)}\n` : ""
  return `\n\n${previous}> ${gutter(location.line)} | ${shown}\n  ${" ".repeat(width)} | ${shown.slice(0, caret).replace(/[^\t]/g, " ")}^`
}

// The 120 units of a long line around `column` (0-based), never splitting a surrogate pair.
const frameWindow = (text: string, column: number): { readonly start: number; readonly end: number } => {
  const from = Math.max(0, Math.min(column - FRAME_WIDTH / 2, text.length - FRAME_WIDTH))
  const to = from + FRAME_WIDTH
  return {
    start: isLowSurrogate(text.charCodeAt(from)) ? from + 1 : from,
    end: isHighSurrogate(text.charCodeAt(to - 1)) ? to - 1 : to,
  }
}

// A long line before the error's line, cut to its first 120 units.
const clip = (text: string): string => {
  if (text.length <= FRAME_WIDTH) return text
  const end = isHighSurrogate(text.charCodeAt(FRAME_WIDTH - 1)) ? FRAME_WIDTH - 1 : FRAME_WIDTH
  return `${text.slice(0, end)}…`
}

const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff
const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff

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
/** Shared suspend snapshot capture for single-run programs and concurrent sessions; leaves `vm` unchanged on error. */
export const captureSuspended = (
  vm: Vm,
  limits: Limits,
  options: {
    readonly label: "run" | "session"
    readonly running?: ReturnType<typeof blockingCalls>
    readonly activeMs: number
    readonly metadata: Json
    readonly maxBytes: number | undefined
    readonly session?: CaptureOptions["session"]
  },
): Suspended | SuspendError => {
  const running = options.running ?? blockingCalls(vm)
  if (running.length > 0) {
    return new SuspendError({
      message: `The ${options.label} can't be suspended while ${running.map((call) => call.path).join(", ")} ${running.length === 1 ? "is" : "are"} running.`,
      running,
    })
  }
  // Idempotent calls in flight are saved as queued so they run again on resume under the same key.
  const idempotent = vm.calls().filter((call) => call.status === "running")
  for (const call of idempotent) call.status = "queued"
  const restoreRunning = () => {
    for (const call of idempotent) call.status = "running"
  }
  const saved = attempt(() =>
    vm.capture({
      limits: {
        timeoutMs: limits.timeoutMs ?? null,
        maxOutputBytes: limits.maxOutputBytes ?? null,
        ...(limits.maxLiveObjects === undefined ? {} : { maxLiveObjects: limits.maxLiveObjects }),
        ...(limits.maxValueDepth === undefined ? {} : { maxValueDepth: limits.maxValueDepth }),
      },
      activeMs: options.activeMs,
      metadata: options.metadata,
      strict: false,
      ...(options.session === undefined ? {} : { session: options.session }),
    }),
  )
  if (!saved.ok) {
    restoreRunning()
    return new SuspendError({
      message: `The ${options.label}'s state couldn't be saved: ${saved.error instanceof Error ? saved.error.message : String(saved.error)}`,
      running: [],
    })
  }
  const blocking = saved.value.blocking
  if (blocking.length > 0) {
    restoreRunning()
    return new SuspendError({
      message: `The ${options.label} can't be suspended while it holds a response from ${[...new Set(blocking)].join(", ")} whose body is still live.`,
      running: [],
    })
  }
  const snapshot = saved.value.snapshot
  if (options.maxBytes !== undefined) {
    const size = toBytes(snapshot).byteLength
    if (size > options.maxBytes) {
      restoreRunning()
      return new SuspendError({
        message: `The ${options.label}'s state takes ${size} bytes, more than the ${options.maxBytes}-byte limit, so it couldn't be suspended.`,
        running: [],
      })
    }
  }
  return { ok: "suspended", state: snapshot }
}

export const boundOutput = (result: Result, maxOutputBytes: number): Result => {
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
