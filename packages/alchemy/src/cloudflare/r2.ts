import type { ReadWriteBucketClient } from "@alchemy.run/cloudflare/R2/ReadWriteBucket"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect, Option, Schema as S } from "effect"
import type { CheckpointStoreError } from "../errors.js"
import type { CheckpointId, SandboxName, SessionId } from "../schema.js"
import type { SessionStorageService } from "../session.js"
import { checkpointError, objectKey, sessionOperation, storage } from "./storage.js"

export interface R2Options {
  readonly prefix?: string
}

/** Keep the returned opaque reference with the checkpoint metadata. Each
 * upload owns a new key, so losing a metadata race cannot overwrite bytes. */
export interface R2CheckpointBlobStore {
  readonly put: (sandbox: SandboxName, id: CheckpointId, bytes: Uint8Array) => Effect.Effect<string, CheckpointStoreError>
  readonly get: (sandbox: SandboxName, id: CheckpointId, key: string) => Effect.Effect<Uint8Array, CheckpointStoreError>
}

function blobs(bucket: ReadWriteBucketClient, prefix: string) {
  return {
    put: (sandbox: string, id: string, bytes: Uint8Array) => Effect.gen(function* () {
      const key = crypto.randomUUID()
      const result = yield* bucket.put(objectKey(prefix, sandbox, id, key), bytes, { onlyIf: { etagDoesNotMatch: "*" } })
      if (!result) return yield* Effect.fail("blob already exists")
      return key
    }),
    get: (sandbox: string, id: string, key: string) => Effect.gen(function* () {
      const body = yield* bucket.get(objectKey(prefix, sandbox, id, key))
      if (!body) return yield* Effect.fail("missing blob")
      return yield* body.bytes()
    }),
  }
}

export function makeR2CheckpointBlobStore(
  bucket: ReadWriteBucketClient, options: R2Options = {},
): Effect.Effect<R2CheckpointBlobStore, never, RuntimeContext> {
  return Effect.map(RuntimeContext, (runtime): R2CheckpointBlobStore => {
    const store = blobs(bucket, (options.prefix ?? "forkscript/") + "checkpoints/")
    return {
      put: (sandbox, id, bytes) => storage(runtime, store.put(sandbox, id, bytes), checkpointError("put")),
      get: (sandbox, id, key) => storage(runtime, store.get(sandbox, id, key), checkpointError("get")),
    }
  })
}

const decode = S.decodeUnknownSync(S.Struct({ runId: S.String, key: S.NonEmptyString }))

/** Only the small manifest is mutable. Concurrent saves race on its ETag.
 * Unreferenced uploads from failed writes may be collected by the host. */
export function makeR2SessionStorage(
  bucket: ReadWriteBucketClient, options: R2Options = {},
): Effect.Effect<SessionStorageService, never, RuntimeContext> {
  return Effect.map(RuntimeContext, (runtime): SessionStorageService => {
    const prefix = options.prefix ?? "forkscript/"
    const store = blobs(bucket, prefix + "blobs/")
    const manifest = (sandbox: SandboxName, id: SessionId) => objectKey(prefix + "sessions/", sandbox, id)
    const current = (key: string) => Effect.gen(function* () {
      const body = yield* bucket.get(key)
      return body ? { ...decode(yield* body.json()), etag: body.etag } : undefined
    })
    return {
      load: (sandbox, id) => sessionOperation(runtime, id, "load", Effect.gen(function* () {
        const saved = yield* current(manifest(sandbox, id))
        if (!saved) return Option.none()
        return Option.some({ runId: saved.runId, bytes: yield* store.get(sandbox, id, saved.key) })
      })),
      save: (sandbox, id, previous, next) => sessionOperation(runtime, id, "save", Effect.gen(function* () {
        const path = manifest(sandbox, id)
        const saved = yield* current(path)
        if (saved?.runId !== previous) return yield* Effect.fail("stale turn")
        const key = yield* store.put(sandbox, id, next.bytes)
        const updated = yield* bucket.put(path, JSON.stringify({ runId: next.runId, key }), {
          onlyIf: saved ? { etagMatches: saved.etag } : { etagDoesNotMatch: "*" },
        })
        if (!updated) return yield* Effect.fail("stale turn")
      })),
      put: (sandbox, id, bytes) => sessionOperation(runtime, id, "put", store.put(sandbox, id, bytes)),
      get: (sandbox, id, key) => sessionOperation(runtime, id, "get", store.get(sandbox, id, key)),
    }
  })
}
