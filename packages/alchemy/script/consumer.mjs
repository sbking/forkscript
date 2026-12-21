// Copied into the standalone npm consumer by e2e.ts. Only the remote services
// are simulated. Node loads the published JS, including Alchemy's real tags.
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { Effect, Layer, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Eval } from "@alchemy.run/ai/CodeMode"
import { GetItem } from "@alchemy.run/aws/DynamoDB/GetItem"
import { PutItem } from "@alchemy.run/aws/DynamoDB/PutItem"
import { GetObject } from "@alchemy.run/aws/S3/GetObject"
import { PutObject } from "@alchemy.run/aws/S3/PutObject"
import { fromDurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState"
import { CheckpointStore, Sandbox } from "@forkscript/alchemy"
import { EvalForkScript } from "@forkscript/alchemy/ai"
import { makeDynamoDBSessionStorage, makeS3BlobStore } from "@forkscript/alchemy/aws"
import {
  makeD1CheckpointStore, makeDurableObjectCheckpointStore, makeKVSessionStorage, makeR2CheckpointBlobStore,
} from "@forkscript/alchemy/cloudflare"
import { makeSqlCheckpointStore, sqlStatements } from "@forkscript/alchemy/sql"
import { FakeWakeScheduler, MemoryCheckpointStore } from "@forkscript/alchemy/testing"

// Resume once, then fork twice from the same completed parent. Run the same
// workflow against all three SQLite implementations as well as the test store.
function workflow(store) {
  return Effect.gen(function* () {
    const sandbox = yield* Sandbox.make("packed", { continuationKey: "consumer-key" })
    const paused = yield* sandbox.run('return 2 * Alchemy.suspend("input")')
    assert.equal(paused._tag, "Suspended")
    const id = paused.checkpointId
    assert.deepEqual(yield* sandbox.resume(id, 3), { _tag: "Completed", value: 6 })
    assert.deepEqual(yield* sandbox.fork(id, 4), { _tag: "Completed", value: 8 })
    assert.deepEqual(yield* sandbox.fork(id, 5), { _tag: "Completed", value: 10 })
    const nodes = yield* sandbox.tree(paused.rootId)
    assert.equal(new Set(nodes.map((node) => node.branchId)).size, 3)
    assert.equal(nodes.filter((node) => node.parentId === id).length, 2)
  }).pipe(Effect.provideService(CheckpointStore, store), Effect.provide(FakeWakeScheduler.layer))
}

const runtime = {
  Type: "Test", id: "packed", env: {}, get: () => Effect.succeed(undefined), set: (key) => Effect.succeed(key),
}
await Effect.runPromise(Effect.gen(function* () {
  yield* workflow(MemoryCheckpointStore.make())
  const evaluator = yield* Eval
  const result = yield* evaluator.run('text("hello"); return await tools.double(7)', { double: async (n) => n * 2 })
  assert.deepEqual(result, { ok: true, output: ["hello"], value: 14 })
  console.log("PASS Sandbox suspend, resume, multi-shot fork and EvalForkScript")
}).pipe(Effect.provide(EvalForkScript), Effect.provideService(RuntimeContext, runtime)))

const bytes = Uint8Array.of(0, 255, 128)
const db = new DatabaseSync(":memory:")
function rows(sql, params) {
  return db.prepare(sql).all(...params.map((p) => p instanceof ArrayBuffer ? new Uint8Array(p) : p))
}

try {
  await Effect.runPromise(Effect.gen(function* () {
    const state = fromDurableObjectState({ storage: {
      transaction: async (body) => body({}),
      sql: { exec: (sql, ...params) => {
        const result = rows(sql, params)
        return { toArray: () => result }
      } },
    } })
    yield* workflow(yield* makeDurableObjectCheckpointStore(state))
    db.exec("DROP TABLE forkscript_checkpoints")
    const d1 = {
      prepare: (sql) => ({ sql, params: [], bind: (...params) => ({ sql, params }) }),
      batch: (statements) => Effect.sync(() => statements.map(({ sql, params }) => ({ results: rows(sql, params) }))),
    }
    yield* workflow(yield* makeD1CheckpointStore(d1))
    const objects = new Map()
    const put = (key, data) => Effect.sync(() => objects.set(key, data.slice()))
    const r2 = yield* makeR2CheckpointBlobStore({
      put, get: (key) => Effect.succeed({ bytes: () => Effect.succeed(objects.get(key)) }),
    })
    const ref = yield* r2.put("packed", "checkpoint", bytes)
    assert.deepEqual(yield* r2.get("packed", "checkpoint", ref), bytes)
    const kv = yield* makeKVSessionStorage({ put, get: (key) => Effect.succeed(objects.get(key)) })
    const key = yield* kv.put("packed", "session", bytes)
    assert.deepEqual(yield* kv.get("packed", "session", key), bytes)
    console.log("PASS Cloudflare Durable Object, D1, R2 and KV")
  }).pipe(Effect.provideService(RuntimeContext, runtime)))

  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const options = { dialect: "sqlite", tablePrefix: "packed_" }
    for (const sql of sqlStatements(options)) db.exec(sql)
    const execute = (sql, params) => Effect.sync(() => rows(sql, params))
    const client = yield* SqlClient.make({
      acquirer: Effect.succeed({ execute, executeUnprepared: execute }),
      compiler: Statement.makeCompilerSqlite(), driver: "sqlite", spanAttributes: [],
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make))
    const store = yield* makeSqlCheckpointStore(options).pipe(Effect.provideService(SqlClient.SqlClient, client))
    yield* workflow(store)
    console.log("PASS Effect SQL checkpoint store on node:sqlite")
  })))
} finally {
  db.close()
}

// A large DynamoDB item must round-trip through the S3 overflow path.
const items = new Map()
const blobs = new Map()
const bindings = Layer.mergeAll(
  Layer.succeed(PutItem, () => Effect.succeed(({ Item }) => Effect.sync(() => {
    items.set(Item.pk.S, structuredClone(Item))
    return {}
  }))),
  Layer.succeed(GetItem, () => Effect.succeed(({ Key }) => Effect.succeed({ Item: items.get(Key.pk.S) }))),
  Layer.succeed(PutObject, () => Effect.succeed(({ Key, Body }) => Effect.sync(() => {
    blobs.set(Key, Body.slice())
    return {}
  }))),
  Layer.succeed(GetObject, () => Effect.succeed(({ Key }) => Effect.succeed({ Body: Stream.make(blobs.get(Key)) }))),
)
await Effect.runPromise(Effect.gen(function* () {
  const bucket = { Type: "AWS.S3.Bucket", LogicalId: "Blobs", FQN: "Blobs" }
  const table = { Type: "AWS.DynamoDB.Table", LogicalId: "State", FQN: "State" }
  const store = yield* makeDynamoDBSessionStorage(table, { blobs: yield* makeS3BlobStore(bucket) })
  const large = new Uint8Array(410 * 1024).fill(42)
  for (const data of [bytes, large]) {
    const key = yield* store.put("packed", "session", data)
    assert.deepEqual(yield* store.get("packed", "session", key), data)
  }
  assert.equal(items.size, 2)
  assert.equal(blobs.size, 1)
  console.log("PASS DynamoDB inline and S3-backed session blobs")
}).pipe(Effect.provide(bindings)))
