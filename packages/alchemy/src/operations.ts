import { Context, Duration, Effect, Schema as S } from "effect"
import { Host, type Diagnostic, type Json } from "forkscript/effect"
import { WakeTiming } from "./schema.js"

// Ordinary guest functions keep the actual perform site in the guest VM.
// The host never trusts an outcome-shaped value returned by guest code.
export const prelude: string = `const Alchemy = Object.freeze({
  suspend: (name, payload) => Fx.perform("Alchemy.suspend", { name, payload, site: new Error().stack }),
  sleep: (after, payload) => Fx.perform("Alchemy.sleep", { after, payload, site: new Error().stack }),
  schedule: options => Fx.perform("Alchemy.schedule", { ...options, site: new Error().stack }),
  waitForWebhook: (name, options = {}) => Fx.perform("Alchemy.waitForWebhook", { ...options, name, site: new Error().stack })
});\n`

export const preludeLines: number = prelude.split("\n").length - 1

// The first frame outside the injected functions is the guest call site.
// This is guest-supplied diagnostic data, never an authorization input.
function location(arg: unknown) {
  if (typeof arg !== "object" || arg === null || !("site" in arg) || typeof arg.site !== "string") return {}
  for (const [, row, col] of arg.site.matchAll(/<program>:(\d+):(\d+)/g)) {
    const line = Number(row) - preludeLines
    const column = Number(col)
    if (line > 0 && Number.isSafeInteger(line) && Number.isSafeInteger(column)) return { location: { line, column } }
  }
  return {}
}

export interface Capture {
  readonly location?: Diagnostic["location"]
  readonly effect: string
  readonly bytes: Uint8Array
  readonly payload?: Json
  readonly timing?: WakeTiming
  readonly webhook?: { readonly mode: "resume" | "fork"; readonly exp?: number; readonly ttlMs?: number }
}

export interface CaptureSlot { captured?: Capture }
export const CurrentCapture: Context.Reference<CaptureSlot | undefined> =
  Context.Reference<CaptureSlot | undefined>("@forkscript/alchemy/Capture", { defaultValue: () => undefined })

const payload = S.optional(S.Json)
const named = S.Struct({ name: S.NonEmptyString, payload })
const webhook = S.Struct({
  ...named.fields, mode: S.optional(S.Literals(["resume", "fork"])), expiresAt: S.optional(S.Int), ttlMs: S.optional(S.Int.check(S.isGreaterThan(0))),
})
const schedule = S.Struct({
  at: S.optional(S.Int), after: S.optional(S.Union([S.Number, S.String])),
  every: S.optional(S.Union([S.Number, S.String])), cron: S.optional(S.String),
  timeZone: S.optional(S.String), payload,
})
const units: Record<string, string> = { ms: "millis", s: "seconds", m: "minutes", h: "hours", d: "days" }
function millis(value: string | number) {
  if (typeof value === "number") return value
  const input = value.replace(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/, (_, n, unit) => `${n} ${units[unit]}`)
  return Duration.toMillis(S.decodeUnknownSync(S.DurationFromString)(input))
}

function decode(op: string, arg: unknown): Omit<Capture, "bytes"> {
  if (op === "Alchemy.suspend") {
    const { name, payload } = S.decodeUnknownSync(named)(arg)
    return { effect: name, ...(payload === undefined ? {} : { payload }) }
  }
  if (op === "Alchemy.waitForWebhook") {
    const { name, payload, mode, expiresAt, ttlMs } = S.decodeUnknownSync(webhook)(arg)
    if (expiresAt !== undefined && ttlMs !== undefined) throw new Error("Ambiguous webhook expiry")
    return {
      effect: name, ...(payload === undefined ? {} : { payload }),
      webhook: { mode: mode ?? "resume", exp: expiresAt, ttlMs },
    }
  }
  const { payload, after, every, ...rest } = S.decodeUnknownSync(schedule)(arg)
  const timing = S.decodeUnknownSync(WakeTiming, { onExcessProperty: "error" })({
    ...rest, ...(after === undefined ? {} : { after: millis(after) }), ...(every === undefined ? {} : { every: millis(every) }),
  })
  return { effect: op, timing, ...(payload === undefined ? {} : { payload }) }
}

const capture = Host.fx((arg: unknown, k) => Effect.gen(function* () {
  const slot = yield* CurrentCapture
  if (!slot || slot.captured) return yield* Effect.fail(Host.fail("InvalidCapture", "Capture is unavailable"))
  const request = yield* Effect.try({
    try: () => decode(k.op, arg),
    catch: () => Host.fail("InvalidRequest", `Invalid ${k.op} arguments`),
  })
  slot.captured = { ...request, ...location(arg), bytes: k.toBytes() }
  return null
}))

export const operations: Readonly<Record<string, Host.EffectHandler<never>>> = {
  "Alchemy.suspend": capture,
  "Alchemy.sleep": capture,
  "Alchemy.schedule": capture,
  "Alchemy.waitForWebhook": capture,
}
