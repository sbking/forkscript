import type { Bucket } from "@alchemy.run/aws/S3/Bucket"
import { DeleteObject } from "@alchemy.run/aws/S3/DeleteObject"
import { GetObject } from "@alchemy.run/aws/S3/GetObject"
import { ListObjectsV2 } from "@alchemy.run/aws/S3/ListObjectsV2"
import { PutObject } from "@alchemy.run/aws/S3/PutObject"
import { Effect, Option, Schema, Stream } from "effect"
import * as Base64Url from "effect/encoding/Base64Url"
import { readBytes } from "../guest-storage.js"
import { SessionStoreError } from "../errors.js"
import type { SandboxName, SessionId } from "../schema.js"
import type { SessionStorageService } from "../session.js"

export interface S3Object {
  readonly bytes: Uint8Array
  readonly etag?: string
}

export interface S3BlobStore {
  readonly get: (key: string) => Effect.Effect<S3Object | undefined, unknown>
  readonly put: (
    key: string, bytes: Uint8Array, condition?: { readonly IfMatch: string } | { readonly IfNoneMatch: "*" },
  ) => Effect.Effect<void, unknown>
}

export interface S3Objects extends S3BlobStore {
  readonly delete: (key: string) => Effect.Effect<void, unknown>
  readonly list: (prefix: string) => Effect.Effect<readonly string[], unknown>
}

export function bindS3Read(bucket: Bucket, maxBytes?: number): Effect.Effect<S3BlobStore["get"], never, GetObject> {
  return Effect.gen(function* () {
    const read = yield* GetObject(bucket)
    return (Key) => Effect.gen(function* () {
      const object = yield* read({ Key }).pipe(Effect.catchTag("NoSuchKey", () => Effect.succeed(undefined)))
      if (!object) return undefined
      if (!object.Body) return yield* Effect.fail(new Error("S3 object has no body"))
      const bytes = yield* (maxBytes === undefined ? Stream.mkUint8Array(object.Body) : readBytes(object.Body, maxBytes))
      return { bytes, etag: object.ETag }
    })
  })
}

/** Acquire only read/write for session and checkpoint storage. */
export function makeS3BlobStore(bucket: Bucket): Effect.Effect<S3BlobStore, never, GetObject | PutObject> {
  return Effect.gen(function* () {
    const get = yield* bindS3Read(bucket)
    const write = yield* PutObject(bucket)
    return {
      get, put: (Key, Body, condition) => Effect.asVoid(write({ Key, Body, ...condition })),
    }
  })
}

export function makeS3Objects(
  bucket: Bucket,
): Effect.Effect<S3Objects, never, GetObject | PutObject | DeleteObject | ListObjectsV2> {
  return Effect.gen(function* () {
    const blobs = yield* makeS3BlobStore(bucket)
    const remove = yield* DeleteObject(bucket)
    const list = yield* ListObjectsV2(bucket)
    return {
      ...blobs,
      delete: (Key) => Effect.asVoid(remove({ Key })),
      list: (Prefix) => Effect.gen(function* () {
        const keys: string[] = []
        let ContinuationToken: string | undefined
        do {
          const page = yield* list({ Prefix, ContinuationToken })
          for (const object of page.Contents ?? []) if (object.Key !== undefined) keys.push(object.Key)
          ContinuationToken = page.NextContinuationToken
        } while (ContinuationToken)
        return keys
      }),
    }
  })
}

const metadata = Schema.fromJsonString(Schema.Struct({ runId: Schema.String, snapshot: Schema.String }))

/** Blobs are immutable. A conditional write to the small head is the commit point. */
export function makeS3SessionStorage(
  bucket: Bucket, prefix = "forkscript/sessions/",
): Effect.Effect<SessionStorageService, never, GetObject | PutObject> {
  return Effect.gen(function* () {
    const blobs = yield* makeS3BlobStore(bucket)
    const path = (sandbox: SandboxName, id: SessionId) => prefix + Base64Url.encode(JSON.stringify([sandbox, id])) + "/"
    const failure = (sessionId: SessionId, operation: string) => (cause: unknown) =>
      new SessionStoreError({ sessionId, operation, cause })
    const head = (base: string) => Effect.gen(function* () {
      const object = yield* blobs.get(base + "head")
      if (!object) return undefined
      const value = yield* Schema.decodeUnknownEffect(metadata)(new TextDecoder().decode(object.bytes))
      return { ...value, etag: object.etag }
    })
    const load = (key: string) => Effect.gen(function* () {
      const object = yield* blobs.get(key)
      if (!object) return yield* Effect.fail("missing blob")
      return object.bytes
    })
    const storage: SessionStorageService = {
      load: (sandbox, id) => Effect.gen(function* () {
        const base = path(sandbox, id)
        const current = yield* head(base)
        if (!current) return Option.none()
        const bytes = yield* load(base + "snapshots/" + Base64Url.encode(current.snapshot))
        return Option.some({ bytes, runId: current.runId })
      }).pipe(Effect.mapError(failure(id, "load"))),
      save: (sandbox, id, previous, next) => Effect.gen(function* () {
        const base = path(sandbox, id)
        const current = yield* head(base)
        if (current?.runId !== previous || (current && !current.etag)) return yield* Effect.fail("stale or unversioned head")
        const snapshot = crypto.randomUUID()
        yield* blobs.put(base + "snapshots/" + Base64Url.encode(snapshot), next.bytes, { IfNoneMatch: "*" })
        const body = new TextEncoder().encode(JSON.stringify({ runId: next.runId, snapshot }))
        yield* blobs.put(base + "head", body, current ? { IfMatch: current.etag! } : { IfNoneMatch: "*" })
      }).pipe(Effect.mapError(failure(id, "save"))),
      put: (sandbox, id, bytes) => Effect.gen(function* () {
        const key = crypto.randomUUID()
        yield* blobs.put(path(sandbox, id) + "blobs/" + Base64Url.encode(key), bytes, { IfNoneMatch: "*" })
        return key
      }).pipe(Effect.mapError(failure(id, "put"))),
      get: (sandbox, id, key) => load(path(sandbox, id) + "blobs/" + Base64Url.encode(key))
        .pipe(Effect.mapError(failure(id, "get"))),
    }
    return storage
  })
}
