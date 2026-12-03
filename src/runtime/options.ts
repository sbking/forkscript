import type { Json } from "../data.js"
import type { Run, Setup } from "./execute.js"
import { continuationKeyBytes } from "./seal.js"

/** Budgets enforced on each run. Time counts active time only, across every resume of a run. */
export type Limits = {
  /** Wall-clock milliseconds before interruption. No default: absent means no timeout. */
  readonly timeoutMs?: number
  /**
   * Maximum UTF-8 bytes retained from the result and logs. Warnings have a separate equal budget; truncation notices
   * are additional.
   */
  readonly maxOutputBytes?: number
}

/**
 * How a host call's arguments carry program values the host can't hold. Every host function in the runtime gets its
 * arguments this way; results are not affected.
 */
export type Translate = {
  /**
   * A program function inside an argument: `"error"` (the default) fails the call; `"drop"` leaves it out, as
   * `JSON.stringify` does: an object's key is left out, an array's item is `null`, and an argument is `undefined`.
   */
  readonly functions?: "error" | "drop" | undefined
  /**
   * A program promise inside an argument: `"error"` (the default) fails the call; `"await"` makes the call wait for it
   * to settle and use its value. A rejection fails the call with its reason.
   */
  readonly promises?: "error" | "await" | undefined
}

/** A runtime's host globals for one run: `Host.fn`, `Host.durableFn`, `Host.namespace`, and plain values of them. */
export type Globals = Readonly<Record<string, unknown>>

/** How `Runtime.make` sets up a runtime: its host globals, host effect comodels, module aliases, limits, and argument translation. */
export type Options<G extends Globals = Globals, E extends Globals = Globals> = {
  /**
   * The globals a program reaches, made for each run when it starts and again when it resumes, so they can keep the
   * run's own state in `run.metadata`.
   */
  readonly globals?: ((run: Run) => G) | undefined
  /**
   * Host handlers for the program's unhandled named effects, by operation name (`"Nav.pick"`), made for each run when
   * it starts and again when it resumes: a `Host.fx((arg, k, call) => ...)` handler gets the paused continuation; any
   * other function is a tail-resumptive comodel whose result answers the `Fx.perform`, a Promise or an Effect TS Effect
   * blocking the program until it settles.
   */
  readonly fx?: ((run: Run) => E) | undefined
  /** Module names that load a global, beyond its own name: `{ bun: "Bun" }` makes `import "bun"` load `Bun`. */
  readonly modules?: Readonly<Record<string, string>> | undefined
  /** Budgets every run gets; none by default. */
  readonly limits?: Limits | undefined
  /** How host calls receive program functions and promises inside arguments; both fail the call by default. */
  readonly translate?: Translate | undefined
  /** When true, strip TypeScript type annotations from guest source code before compiling to bytecode. */
  readonly typescript?: boolean | undefined
  /**
   * The secret that seals continuation bytes (`k.toBytes()` in a program, and a `Host.fx` continuation's
   * `toBytes()`) in an authenticated, encrypted continuation envelope: Encrypt-then-MAC, with the payload encrypted
   * (SHA-256 in counter mode under a fresh nonce) and the envelope authenticated with HMAC-SHA256, under keys derived
   * from this one (see `seal.ts`).
   * Continuation bytes are only restored when this runtime's key authenticates them, so tampered or foreign bytes are
   * refused before anything in them is decrypted or decoded, and their contents are not readable without the key. By
   * default each runtime makes its own random key, so its continuations restore only in it; give runtimes (in other
   * processes or workers) the same key to move continuations between them. Keep it secret: anyone holding it can read
   * continuations and mint ones those runtimes run.
   */
  readonly continuationKey?: Uint8Array | string | undefined
}

/** Options for `Runtime.program`. */
export type ProgramOptions = {
  /** Read-only JSON values bound in the program's outer scope (shadowable by top-level declarations). */
  readonly bindings?: Readonly<Record<string, Json>> | undefined
  /** Names this run's host calls (`<runId>:<callId>`); a random UUID by default. */
  readonly runId?: string | undefined
}

/** How `program.suspend` saves a run's state. */
export type SuspendOptions = {
  /** The most bytes a saved state may take; a larger one fails the suspend, and the run goes on. */
  readonly maxBytes?: number
}

/** A runtime's setup from its options. Throws a `RangeError` for invalid limits. */
export const makeSetup = <R>(options: Options<Globals, Globals>): Setup<R> => ({
  limits: {
    timeoutMs: validateLimit("timeoutMs", options.limits?.timeoutMs, 1),
    maxOutputBytes: validateLimit("maxOutputBytes", options.limits?.maxOutputBytes, 0),
  },
  globals: options.globals,
  fx: options.fx,
  modules: options.modules,
  translate: {
    functions: options.translate?.functions ?? "error",
    promises: options.translate?.promises ?? "error",
  },
  typescript: options.typescript === true,
  continuationKey: continuationKeyBytes(options.continuationKey),
})

const validateLimit = (name: string, value: number | undefined, minimum: number): number | undefined => {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum)) {
    throw new RangeError(`${name} must be a safe integer greater than or equal to ${minimum}.`)
  }
  return value
}
