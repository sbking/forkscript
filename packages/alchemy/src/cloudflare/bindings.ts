import type { QueryDatabaseClient } from "@alchemy.run/cloudflare/D1/QueryDatabase"
import type { ReadNamespaceClient } from "@alchemy.run/cloudflare/KV/ReadNamespace"
import type { ReadWriteNamespaceClient } from "@alchemy.run/cloudflare/KV/ReadWriteNamespace"
import type { WriteQueueClient } from "@alchemy.run/cloudflare/Queues/WriteQueue"
import type { ReadBucketClient } from "@alchemy.run/cloudflare/R2/ReadBucket"
import type { ReadWriteBucketClient } from "@alchemy.run/cloudflare/R2/ReadWriteBucket"
import type { AIClient } from "@alchemy.run/cloudflare/Workers/AI"
import type { SecretKeyAccessor } from "@alchemy.run/cloudflare/Workers/SecretKey"
import type { AiModels } from "@cloudflare/workers-types"
import { CapabilityDenied } from "alchemy/CapabilityGraph"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect, Schema as S, Stream } from "effect"
import { Host } from "forkscript/effect"
import { type GuestStorageOptions, readBytes, readLimit } from "../guest-storage.js"
import { SandboxConfigurationError } from "../errors.js"

type Binding = Host.Fn<RuntimeContext>

// Only explicit operations cross the boundary. Keep the client's own guard
// on the executing fiber, and never pass provider diagnostics to the guest.
function binding<A, E>(
  args: S.Codec<A, unknown>, run: (input: A) => Effect.Effect<unknown, E, RuntimeContext>,
): Binding {
  const failed = () => Host.fail("CloudflareError", "Cloudflare operation failed")
  return Host.fn((values: readonly unknown[]) => Effect.gen(function* () {
    const input = yield* S.decodeUnknownEffect(args)(values)
    const result = yield* run(input)
    return yield* S.decodeUnknownEffect(S.Json)(result)
  }).pipe(
    Effect.mapError(failed),
    Effect.catchDefect((cause) => cause instanceof CapabilityDenied ? Effect.die(cause) : Effect.fail(failed())),
  ), { type: "async" })
}

const read = S.Tuple([S.String])
const write = S.Tuple([S.String, S.String])

function storageOptions(options: string | GuestStorageOptions) {
  const config = typeof options === "string" ? { prefix: options } : options
  return { prefix: config.prefix ?? "", limit: readLimit(config) }
}

export function r2Get(bucket: ReadBucketClient, options: string | GuestStorageOptions = {}): Binding {
  const { prefix, limit } = storageOptions(options)
  return binding(read, ([key]) => Effect.gen(function* () {
    const object = yield* bucket.get(prefix + key)
    return object ? new TextDecoder().decode(yield* readBytes(object.body, limit)) : null
  }))
}

export function r2Put(bucket: ReadWriteBucketClient, options: string | GuestStorageOptions = {}): Binding {
  const { prefix } = storageOptions(options)
  return binding(write, ([key, value]) => Effect.as(bucket.put(prefix + key, value), null))
}

export function kvGet(ns: ReadNamespaceClient, options: string | GuestStorageOptions = {}): Binding {
  const { prefix, limit } = storageOptions(options)
  return binding(read, ([key]) => Effect.gen(function* () {
    const stream = yield* ns.get(prefix + key, "stream")
    if (!stream) return null
    const body = Stream.fromReadableStream<Uint8Array, unknown>({ evaluate: () => stream, onError: (error) => error })
    return new TextDecoder().decode(yield* readBytes(body, limit))
  }))
}

export function kvPut(ns: ReadWriteNamespaceClient, options: string | GuestStorageOptions = {}): Binding {
  const { prefix } = storageOptions(options)
  return binding(write, ([key, value]) => Effect.as(ns.put(prefix + key, value), null))
}

/** The host fixes the statement. Guest arguments are always bound values. */
export function d1Query(db: QueryDatabaseClient, sql: string): Binding {
  return binding(S.Array(S.Union([S.String, S.Finite, S.Null])), (values) => Effect.gen(function* () {
    const statement = db.prepare(sql)
    // A PreparedStatement is not guarded by CapabilityGraph. Execute through
    // the guarded client, never through statement.all() or a raw binding.
    const [result] = yield* db.batch([values.length ? statement.bind(...values) : statement])
    return result.results
  }))
}

export function queueSend(queue: WriteQueueClient): Binding {
  return binding(S.Tuple([S.Json]), ([body]) => Effect.as(queue.send(body), null))
}

/** Expose a single catalog model and let the host control inference options. */
export function aiRun<Name extends keyof AiModels>(
  ai: AIClient, model: Name, inputs: (prompt: string) => AiModels[Name]["inputs"],
): Binding {
  return binding(read, ([prompt]) => ai.run(model, inputs(prompt)))
}

export interface SandboxKeys {
  readonly continuationKey: Uint8Array
  /** Bytes accepted by Sandbox.make's webhook option. */
  readonly webhookKey: Uint8Array
  readonly webhookCryptoKey: CryptoKey
}

/** Use a non-extractable Workers.SecretKey HMAC-SHA-256 signing key.
 * The two domain-separated subkeys are host configuration, never globals. */
export function deriveSandboxKeys(
  secret: SecretKeyAccessor, sandbox: string,
): Effect.Effect<SandboxKeys, SandboxConfigurationError, RuntimeContext> {
  return Effect.flatMap(secret, (key) => Effect.tryPromise({
    try: async () => {
      if (!S.is(S.Struct({ name: S.Literal("HMAC"), hash: S.Struct({ name: S.Literal("SHA-256") }) }))(key.algorithm)) {
        throw new Error("Expected HMAC-SHA-256")
      }
      const derive = async (purpose: string) => new Uint8Array(await crypto.subtle.sign(
        "HMAC", key, new TextEncoder().encode(JSON.stringify(["forkscript/v1", purpose, sandbox])),
      ))
      const continuationKey = await derive("continuation")
      const webhookKey = await derive("webhook")
      const webhookCryptoKey = await crypto.subtle.importKey("raw", webhookKey,
        { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
      return { continuationKey, webhookKey, webhookCryptoKey }
    },
    catch: () => new SandboxConfigurationError({ detail: "Workers.SecretKey must support HMAC-SHA-256 signing" }),
  }))
}
