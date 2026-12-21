import type { ReadWriteNamespaceClient } from "@alchemy.run/cloudflare/KV/ReadWriteNamespace"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect, Option, Schema as S } from "effect"
import type { SandboxName, SessionId } from "../schema.js"
import type { SessionStorageService } from "../session.js"
import { objectKey, sessionOperation } from "./storage.js"

export interface KVOptions {
  readonly prefix?: string
}

/** For single-writer, eventually consistent sessions only. KV has no atomic
 * compare-and-swap. The run ID detects visible stale turns, but concurrent
 * writers or a stale replica can still lose updates. */
export function makeKVSessionStorage(
  ns: ReadWriteNamespaceClient, options: KVOptions = {},
): Effect.Effect<SessionStorageService, never, RuntimeContext> {
  return Effect.map(RuntimeContext, (runtime): SessionStorageService => {
    const prefix = options.prefix ?? "forkscript/"
    const load = (sandbox: SandboxName, id: SessionId) => Effect.gen(function* () {
      const { value, metadata } = yield* ns.getWithMetadata(objectKey(prefix + "sessions/", sandbox, id), "arrayBuffer")
      if (value === null) return Option.none()
      const { runId } = S.decodeUnknownSync(S.Struct({ runId: S.String }))(metadata)
      return Option.some({ runId, bytes: new Uint8Array(value) })
    })
    return {
      load: (sandbox, id) => sessionOperation(runtime, id, "load", load(sandbox, id)),
      save: (sandbox, id, previous, next) => sessionOperation(runtime, id, "save", Effect.gen(function* () {
        const saved = Option.getOrUndefined(yield* load(sandbox, id))
        if (saved?.runId !== previous) return yield* Effect.fail("stale turn")
        yield* ns.put(objectKey(prefix + "sessions/", sandbox, id), next.bytes, { metadata: { runId: next.runId } })
      })),
      put: (sandbox, id, bytes) => sessionOperation(runtime, id, "put", Effect.gen(function* () {
        const key = crypto.randomUUID()
        yield* ns.put(objectKey(prefix + "blobs/", sandbox, id, key), bytes)
        return key
      })),
      get: (sandbox, id, key) => sessionOperation(runtime, id, "get", Effect.gen(function* () {
        const bytes = yield* ns.get(objectKey(prefix + "blobs/", sandbox, id, key), "arrayBuffer")
        if (bytes === null) return yield* Effect.fail("missing blob")
        return new Uint8Array(bytes)
      })),
    }
  })
}
