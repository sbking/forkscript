import { Clock, Effect, Redacted, Schema as S } from "effect"
import { WebhookSignatureError } from "./errors.js"
import { CheckpointId, SandboxName } from "./schema.js"

export type WebhookKey = string | Uint8Array | Redacted.Redacted<string>
export interface WebhookClaims {
  readonly checkpointId: CheckpointId
  readonly sandbox: SandboxName
  readonly mode: "resume" | "fork"
  /** Unix time in milliseconds. */
  readonly exp?: number
}

const claims = S.fromJsonString(S.Struct({
  checkpointId: CheckpointId, sandbox: SandboxName, mode: S.Literals(["resume", "fork"]), exp: S.optionalKey(S.Int),
}))
const encode = S.encodeSync(S.Uint8ArrayFromBase64Url)
const decode = S.decodeUnknownSync(S.Uint8ArrayFromBase64Url)
const utf8 = new TextEncoder()
const invalid = () => new WebhookSignatureError({ reason: "invalid" })

function importKey(secret: WebhookKey) {
  const key = Redacted.isRedacted(secret) ? Redacted.value(secret) : secret
  return crypto.subtle.importKey("raw", typeof key === "string" ? utf8.encode(key) : new Uint8Array(key),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
}

export function mintWebhookToken(secret: WebhookKey, value: WebhookClaims): Effect.Effect<string, WebhookSignatureError> {
  return Effect.tryPromise({
    try: async () => {
      const body = encode(utf8.encode(S.encodeSync(claims)(value)))
      const signature = await crypto.subtle.sign("HMAC", await importKey(secret), utf8.encode(body))
      return `${body}.${encode(new Uint8Array(signature))}`
    },
    catch: invalid,
  })
}

export function verifyWebhookToken(
  secret: WebhookKey, token: string, sandbox: SandboxName,
): Effect.Effect<WebhookClaims, WebhookSignatureError> {
  return Effect.gen(function* () {
    const value = yield* Effect.tryPromise({
      try: async () => {
        const [body, mac, ...rest] = token.split(".")
        if (!body || !mac || rest.length) throw invalid()
        const signature = new Uint8Array(decode(mac))
        if (encode(signature) !== mac ||
          !await crypto.subtle.verify("HMAC", await importKey(secret), signature, utf8.encode(body))) throw invalid()
        return S.decodeUnknownSync(claims)(new TextDecoder().decode(decode(body)))
      },
      catch: invalid,
    })
    if (value.sandbox !== sandbox) return yield* new WebhookSignatureError({ reason: "sandbox" })
    if (value.exp !== undefined && value.exp <= (yield* Clock.currentTimeMillis)) {
      return yield* new WebhookSignatureError({ reason: "expired" })
    }
    return value
  })
}
