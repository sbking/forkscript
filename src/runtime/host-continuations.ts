// ForkScript's `Host.fx` continuations: the sealed bytes of a run stopped at an `Fx.perform` a host handler took, and
// the restored runs each shot of one is (`k.resume`, `k.throw`, `k.abort`, and `Runtime.resumeContinuation` & co.).
// Kept apart from `execute.ts`, which only stops a run for a handler and hands it the continuation (`Running`).

import { fromJson, type Json } from "../data.js"
import { inAllocationWorld } from "../world.js"
import { header, type Snapshot, SnapshotError, stringifyHolding } from "../snapshot/snapshot.js"
import { type Call, Fn as HostFn, type HostContinuation, HostWork } from "./contract.js"
import { instanceOf, isError, isPromise, promiseThen } from "./extensions.js"
import { normalizeError } from "./errors.js"
import {
  checkDurableCalls,
  finishExecution,
  instantiate,
  keyOf,
  restoreInto,
  resumeGlobalObject,
  savedGlobalObject,
  type Result,
  type Run,
  Running,
  type RunOptions,
  type Setup,
} from "./execute.js"
import type { Interpreter } from "./interpreter.js"
import { PendingThrow, Throw } from "./model.js"
import { openSealed, seal } from "./seal.js"

// v2: the codec, bytecode and opcode tables changed with the cd8bc92 re-anchor (DataView, error traces, INC_LOCAL and
// EACH, compiler 8); the format is also the seal's domain, so v1 bytes are refused before anything is decoded.
const HOST_CONTINUATION_FORMAT = "forkscript-host-continuation-v2"

type HostContinuationEnvelope = {
  readonly format: typeof HOST_CONTINUATION_FORMAT
  readonly op: string
  readonly snapshot: Snapshot
}

// Host continuation bytes are sealed with the runtime's continuation key (see `seal.ts`): only a runtime holding the
// same key restores them, and it checks the seal before parsing anything.
export const encodeHostContinuation = (key: Uint8Array, op: string, snapshot: Snapshot): Uint8Array =>
  seal(
    key,
    HOST_CONTINUATION_FORMAT,
    new TextEncoder().encode(stringifyHolding({ format: HOST_CONTINUATION_FORMAT, op, snapshot }, snapshot)),
  )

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

// How each `Host.fx` continuation handed to a handler runs a shot (see `Running`'s host effect stop).
export const continuationShots = new WeakMap<
  object,
  (action: RestoreAction, options: RunOptions | undefined) => Promise<Result | undefined>
>()

/**
 * Runs a shot of a `Host.fx` continuation `k` under `options` rather than the run that made it: the Effect adapter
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
  if (shoot === undefined) return Promise.reject(new TypeError("Not a host continuation handed to a Host.fx handler."))
  return shoot(action, options)
}

/** What a restored host continuation does at its paused `Fx.perform`. */
export type RestoreAction =
  | { readonly kind: "resume"; readonly value: unknown }
  | { readonly kind: "throw"; readonly error: unknown }
  | { readonly kind: "abort"; readonly reason: unknown }

export const runRestoredHostContinuation = async <R>(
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
  if (saw.session !== undefined) throw new SnapshotError("A host continuation cannot restore a session snapshot.")
  const resumed: Setup<R> = {
    ...setup,
    continuationKey: keyOf(setup),
    globalObject: savedGlobalObject(setup, saw),
    limits: {
      timeoutMs: setup.limits.timeoutMs ?? saw.limits.timeoutMs ?? undefined,
      maxOutputBytes: setup.limits.maxOutputBytes ?? saw.limits.maxOutputBytes ?? undefined,
      maxValueDepth: setup.limits.maxValueDepth ?? saw.limits.maxValueDepth,
      maxLiveObjects: setup.limits.maxLiveObjects ?? saw.limits.maxLiveObjects ?? undefined,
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

/** A fresh instance holding `snapshot`'s state, with `action` applied at the paused `Fx.perform`. */
const prepareRestored = <R>(
  resumed: Setup<R>,
  run: Run,
  snapshot: Snapshot,
  action: RestoreAction,
): Interpreter<R> => {
  const hostNames = new Set<string>()
  const fresh = instantiate(resumed, run, { hostNames })
  restoreInto(snapshot, fresh.vm)
  checkDurableCalls(fresh)
  if (resumed.globalObject !== undefined) {
    resumeGlobalObject(fresh, resumed.globalObject, hostNames, snapshot.header.globalObject !== undefined)
  }
  inAllocationWorld(fresh.vm.activeWorld, () => {
    if (action.kind === "resume") {
      const val =
        fresh.hosts !== undefined
          ? fresh.hosts.fromHost(action.value, "continuation.resume", undefined)
          : fromJson(fresh, (action.value as Json) ?? null)
      fresh.vm.resumeFromHostEffect(val)
    } else if (action.kind === "throw") {
      const errVal =
        isError(action.error)
          ? action.error
          : new Throw(
              fresh.hosts !== undefined
                ? fresh.hosts.fromHost(action.error, "continuation.throw", undefined)
                : fromJson(fresh, (action.error as Json) ?? null),
            )
      fresh.vm.throwFromHost(errVal)
    } else {
      const reasonVal =
        fresh.hosts !== undefined
          ? fresh.hosts.fromHost(action.reason, "continuation.abort", undefined)
          : fromJson(fresh, (action.reason as Json) ?? null)
      fresh.vm.abortFromHostEffect(reasonVal)
    }
  })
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

/** Resumes a serialized host continuation (`k.toBytes()`) by throwing `error` at the paused `Fx.perform` site. */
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

// Wraps a Promise returned by a host effect comodel into a blocking HostWork so `Fx.perform` stays colorless.
const promiseToHostWork = (promise: Promise<unknown>): HostWork =>
  new HostWork((_context, done) => {
    let cancelled = false
    promiseThen.call(
      promise,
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

// Normalizes a host effect entry (Host.fn or plain function) into a blocking HostFn for colorless `Fx.perform`.
export const wrapHostEffect = (
  entry: unknown,
  adapt: ((value: unknown, call: Call) => unknown) | undefined,
): HostFn<unknown> => {
  const invoke = (args: ReadonlyArray<unknown>, call: Call): unknown => {
    let res: unknown
    if (instanceOf(entry, HostFn)) {
      res = entry.run(args, call)
    } else if (typeof entry === "function") {
      res = (entry as (arg: unknown, call: Call) => unknown)(args[0], call)
    } else {
      throw new TypeError("Host effect handler must be a function or Host.fn.")
    }
    if (adapt !== undefined) res = adapt(res, call)
    if (isPromise(res)) return promiseToHostWork(res)
    return res
  }
  return new HostFn(invoke, "sync", false, undefined, false, false)
}
