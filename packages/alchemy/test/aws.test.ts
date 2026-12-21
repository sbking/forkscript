import { exerciseLease } from "./lease.js"
import { expect, test } from "bun:test"
import type { Bucket } from "@alchemy.run/aws/S3/Bucket"
import { DeleteObject } from "@alchemy.run/aws/S3/DeleteObject"
import { GetObject } from "@alchemy.run/aws/S3/GetObject"
import { ListObjectsV2 } from "@alchemy.run/aws/S3/ListObjectsV2"
import { PutObject } from "@alchemy.run/aws/S3/PutObject"
import { GetItem } from "@alchemy.run/aws/DynamoDB/GetItem"
import { PutItem, type PutItemRequest } from "@alchemy.run/aws/DynamoDB/PutItem"
import { Query } from "@alchemy.run/aws/DynamoDB/Query"
import type { Table } from "@alchemy.run/aws/DynamoDB/Table"
import { TransactWriteItems } from "@alchemy.run/aws/DynamoDB/TransactWriteItems"
import { UpdateItem } from "@alchemy.run/aws/DynamoDB/UpdateItem"
import { ConditionalCheckFailedException, TransactionCanceledException } from "@distilled.cloud/aws/dynamodb"
import { NoSuchKey, PreconditionFailed } from "@distilled.cloud/aws/s3"
import * as Graph from "alchemy/CapabilityGraph"
import { Callbacks, type CallbackScheduleOptions } from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect, Layer, Option, type Scope, Stream } from "effect"
import {
  checkpointTableProps, getItem, getObject, listObjects, makeAwsWakeScheduler, makeDynamoDBCheckpointStore,
  makeDynamoDBSessionStorage, makeS3BlobStore, makeS3Objects, makeS3SessionStorage, putItem, putObject, query,
} from "../src/aws/index.js"
import { CheckpointStore } from "../src/checkpoint.js"
import { Sandbox } from "../src/sandbox.js"
import { BranchId, CheckpointId, RootId, SandboxName, SessionId } from "../src/schema.js"
import { FakeWakeScheduler, MemoryCheckpointStore, withCapabilityPolicy } from "../src/testing/index.js"

const bucket = { Type: "AWS.S3.Bucket", LogicalId: "Objects", FQN: "Objects" } as Bucket
const table = { Type: "AWS.DynamoDB.Table", LogicalId: "State", FQN: "State" } as Table
const sandbox = SandboxName.make("agent"), other = SandboxName.make("other")
const id = CheckpointId.make("p"), rootId = RootId.make(id)
const initial = {
  id, rootId, sandbox, effect: "sleep", payload: null, branchId: BranchId.make("base"),
  limits: { timeoutMs: 150 }, timing: { after: 50 }, createdAt: 1,
}
const child = { id: CheckpointId.make("child"), branchId: BranchId.make("branch"), createdAt: 2, input: false }
const bytes = Uint8Array.of(0xff, 0, 0xfe, 0xc0, 0x80)
type Item = PutItemRequest["Item"]

// Provide the operation implementations under Alchemy's own Binding.Service
// tags so acquisition, resource identity and runtime policy guards stay real.
function fixture() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>()
  const items = new Map<string, Item>()
  const calls = { reads: 0, pages: 0, invalidateHead: false, cancel: "" }
  const layer = Layer.mergeAll(
    Layer.succeed(GetObject, () => Effect.succeed(({ Key }) => Effect.gen(function* () {
      calls.reads++
      const value = objects.get(Key)
      if (!value) return yield* new NoSuchKey({})
      return { Body: Stream.make(value.bytes.subarray(0, 2), value.bytes.subarray(2)), ETag: value.etag }
    }))),
    Layer.succeed(PutObject, () => Effect.succeed(({ Key, Body, IfMatch, IfNoneMatch }) => Effect.gen(function* () {
      if (!(Body instanceof Uint8Array)) throw new Error("expected binary body")
      if ((IfNoneMatch === "*" && objects.has(Key)) ||
          (IfMatch && (calls.invalidateHead || IfMatch !== objects.get(Key)?.etag))) {
        return yield* new PreconditionFailed({})
      }
      objects.set(Key, { bytes: new Uint8Array(Body), etag: crypto.randomUUID() })
      return {}
    }))),
    Layer.succeed(DeleteObject, () => Effect.succeed(({ Key }) => Effect.sync(() => {
      objects.delete(Key)
      return {}
    }))),
    Layer.succeed(ListObjectsV2, () => Effect.succeed((request) => Effect.sync(() => {
      const keys = [...objects.keys()].filter((k) => k.startsWith(request?.Prefix ?? ""))
      const start = Number(request?.ContinuationToken ?? 0)
      return {
        Contents: keys.slice(start, start + 1).map((Key) => ({ Key })),
        NextContinuationToken: keys.length > start + 1 ? String(start + 1) : undefined,
      }
    }))),
    Layer.succeed(GetItem, () => Effect.succeed(({ Key }) => Effect.sync(() => ({
      Item: structuredClone(items.get(Key.pk!.S!)),
    })))),
    Layer.succeed(PutItem, () => Effect.succeed((request) => Effect.gen(function* () {
      const at = request.Item.pk!.S!
      const existing = items.get(at)
      if (request.ConditionExpression === "attribute_not_exists(pk)" && existing) {
        return yield* new ConditionalCheckFailedException({})
      }
      if (request.ConditionExpression === "#run = :previous" &&
          existing?.runId?.S !== request.ExpressionAttributeValues?.[":previous"]?.S) {
        return yield* new ConditionalCheckFailedException({})
      }
      items.set(at, structuredClone(request.Item))
      return {}
    }))),
    Layer.succeed(UpdateItem, () => Effect.succeed((request) => Effect.gen(function* () {
      const row = items.get(request.Key.pk!.S!)
      const v = request.ExpressionAttributeValues!
      const claim = request.ReturnValues === "ALL_NEW"
      expect(request.ConditionExpression).toBe(claim
        ? "#version = :expected AND (#status = :suspended OR (#status = :running AND #lease <= :now))"
        : "#status = :running AND #version = :expected")
      const running = row?.status?.S === "running"
      const allowed = claim ? row?.status?.S === "suspended" || (running && Number(row?.leaseUntil?.N) <= Number(v[":now"]?.N)) : running
      if (!row || !allowed || row.version?.N !== v[":expected"]?.N) return yield* new ConditionalCheckFailedException({})
      const [set, remove] = request.UpdateExpression!.split(" REMOVE ")
      if (remove) delete row[request.ExpressionAttributeNames![remove]!]
      for (const assignment of set.slice(4).split(", ")) {
        const [name, value] = assignment.split(" = ")
        row[request.ExpressionAttributeNames![name]!] = v[value]
      }
      return claim ? { Attributes: structuredClone(row) } : {}
    }))),
    Layer.succeed(TransactWriteItems, () => Effect.succeed(({ TransactItems }) => Effect.gen(function* () {
      const check = TransactItems[0].ConditionCheck!, put = TransactItems[1].Put!
      expect(check.Table).toBe(table.LogicalId)
      expect(put.Table).toBe(table.LogicalId)
      expect(check.ConditionExpression).toBe("attribute_exists(pk) AND #status <> :aborted")
      expect(check.ExpressionAttributeValues?.[":aborted"]).toEqual({ S: "aborted" })
      expect(put.ConditionExpression).toBe("attribute_not_exists(pk)")
      const at = put.Item.pk!.S!
      const missing = calls.cancel === "parent" || !items.has(check.Key.pk!.S!) || items.get(check.Key.pk!.S!)?.status?.S === "aborted"
      if (missing || items.has(at) || calls.cancel) return yield* new TransactionCanceledException({
        CancellationReasons: [
          { Code: missing ? "ConditionalCheckFailed" : "None" },
          { Code: items.has(at) ? "ConditionalCheckFailed" : calls.cancel || "None" },
        ],
      })
      items.set(at, structuredClone(put.Item))
      return {}
    }))),
    Layer.succeed(Query, () => Effect.succeed((request) => Effect.sync(() => {
      calls.pages++
      const name = request.IndexName ? "rootId" : "pk"
      const value = request.ExpressionAttributeValues![request.IndexName ? ":root" : ":pk"]!.S
      expect(request.ExpressionAttributeNames!["#" + (request.IndexName ? "root" : "pk")]).toBe(name)
      const rows = [...items.values()].filter((row) => row[name]?.S === value)
      const index = request.ExclusiveStartKey ? rows.findIndex((row) => row.pk?.S === request.ExclusiveStartKey?.pk?.S) + 1 : 0
      return {
        Items: rows.slice(index, index + 1),
        LastEvaluatedKey: index + 1 < rows.length ? { pk: rows[index].pk } : undefined,
      }
    }))),
  )
  return { layer, objects, items, calls }
}

test("S3 binary helpers collect split streams, page keys and distinguish NoSuchKey", () => {
  const { layer } = fixture()
  return Effect.runPromise(Effect.gen(function* () {
    const s3 = yield* makeS3Objects(bucket)
    expect(yield* s3.get("missing")).toBeUndefined()
    yield* s3.put("a/1", bytes)
    yield* s3.put("a/2", new Uint8Array())
    expect((yield* s3.get("a/1"))?.bytes).toEqual(bytes)
    expect((yield* s3.get("a/2"))?.bytes).toHaveLength(0)
    expect(yield* s3.list("a/")).toEqual(["a/1", "a/2"])
    yield* s3.delete("a/1")
    expect(yield* s3.get("a/1")).toBeUndefined()
  }).pipe(Effect.provide(layer)))
})

test("DynamoDB conditional writes, transaction cancellation and scoped paginated GSI", () => {
  const { layer, calls, items } = fixture()
  return Effect.runPromise(Effect.gen(function* () {
    expect(checkpointTableProps()).toMatchObject({
      partitionKey: "pk", attributes: { pk: "S", rootId: "S" },
      globalSecondaryIndexes: [{ indexName: "rootId", partitionKey: "rootId" }],
    })
    const store = yield* makeDynamoDBCheckpointStore(table)
    const original = yield* store.create(initial, bytes)
    expect([...items.values()][0].bytes?.B).toEqual(bytes)
    expect((yield* Effect.flip(store.create(initial, new Uint8Array())))._tag).toBe("CheckpointConflict")
    expect((yield* Effect.flip(store.exportBytes(other, id)))._tag).toBe("CheckpointNotFound")
    expect((yield* Effect.flip(store.claimForResume(other, id, 0)))._tag).toBe("CheckpointNotFound")
    calls.cancel = "parent"
    expect(yield* Effect.flip(store.createForkChild(sandbox, id, child))).toMatchObject({
      _tag: "CheckpointConflict", checkpointId: id,
    })
    calls.cancel = "TransactionConflict"
    expect((yield* Effect.flip(store.createForkChild(sandbox, id, child)))._tag).toBe("CheckpointStoreError")
    calls.cancel = ""
    const fork = yield* store.createForkChild(sandbox, id, child)
    expect(fork.record.timing).toBeUndefined()
    expect(fork.record).toMatchObject({ status: "running", version: 0, parentId: id, input: false })
    fork.bytes.fill(0)
    expect(yield* Effect.flip(store.createForkChild(sandbox, id, child))).toMatchObject({
      _tag: "CheckpointConflict", checkpointId: child.id,
    })
    yield* store.complete(sandbox, child.id, 0, { _tag: "Aborted" })
    expect(yield* store.exportBytes(sandbox, id)).toEqual({ record: original, bytes })
    expect((yield* Effect.flip(store.claimForResume(sandbox, id, 9)))._tag).toBe("CheckpointConflict")
    expect(yield* store.claimForResume(sandbox, id, 0, null)).toMatchObject({
      record: { status: "running", version: 1, input: null }, bytes,
    })
    expect(yield* Effect.flip(store.claimForResume(sandbox, id, 0))).toMatchObject({
      _tag: "CheckpointConflict", actualVersion: 1, status: "running",
    })
    yield* store.complete(sandbox, id, 1, { _tag: "Completed", value: 0 })
    expect((yield* Effect.flip(store.complete(sandbox, id, 1, { _tag: "Aborted" })))._tag).toBe("CheckpointConflict")
    yield* store.create({ ...initial, sandbox: other }, bytes)
    const tree = yield* store.listTree(sandbox, rootId)
    expect(calls.pages).toBe(2)
    expect(tree.map((r) => r.status)).toEqual(["completed", "aborted"])
    expect(tree[0].outcome).toEqual({ _tag: "Completed", value: 0 })
    yield* exerciseLease(store)
  }).pipe(Effect.provide(layer)))
})

test("DynamoDB offloads large bytes and forks reuse an immutable S3 reference", () => {
  const { layer, objects, items } = fixture()
  return Effect.runPromise(Effect.gen(function* () {
    const large = new Uint8Array(256 * 1024 + 1).fill(254)
    const inline = yield* makeDynamoDBCheckpointStore(table)
    expect((yield* Effect.flip(inline.create(initial, large)))._tag).toBe("CheckpointStoreError")
    const blobs = yield* makeS3BlobStore(bucket)
    const store = yield* makeDynamoDBCheckpointStore(table, { blobs })
    yield* store.create(initial, large)
    expect((yield* store.createForkChild(sandbox, id, child)).bytes).toEqual(large)
    expect(objects.size).toBe(1)
    expect([...items.values()].every((item) => item.blob?.S && !item.bytes)).toBe(true)
    expect((yield* Effect.flip(store.create(initial, new Uint8Array(410_000))))._tag).toBe("CheckpointConflict")
    expect((yield* store.exportBytes(sandbox, id)).bytes).toEqual(large)
    const [key, object] = [...objects][0]
    expect(key.startsWith("forkscript/blobs/agent/p/")).toBe(true)
    objects.delete(key)
    expect((yield* Effect.flip(store.claimForResume(sandbox, id, 0)))._tag).toBe("CheckpointStoreError")
    objects.set(key, object)
    expect((yield* store.claimForResume(sandbox, id, 0)).bytes).toEqual(large)
    yield* store.complete(sandbox, id, 1, { _tag: "Aborted" })
    expect(yield* Effect.flip(store.createForkChild(sandbox, id, { ...child, id: CheckpointId.make("again") })))
      .toMatchObject({ _tag: "CheckpointConflict", actualStatus: "aborted" })
  }).pipe(Effect.provide(layer)))
})

for (const kind of ["S3", "DynamoDB", "DynamoDB + S3"]) {
  test(kind + " sessions preserve committed heads and isolate cold blobs", () => {
    const { layer, calls } = fixture()
    return Effect.runPromise(Effect.gen(function* () {
      const storage = kind === "S3" ? yield* makeS3SessionStorage(bucket)
        : yield* makeDynamoDBSessionStorage(table, kind === "DynamoDB" ? {} : { blobs: yield* makeS3BlobStore(bucket) })
      const session = SessionId.make("x/y")
      const first = { runId: "first", bytes }
      const next = { runId: "next", bytes: kind === "DynamoDB + S3" ? new Uint8Array(420_000) : Uint8Array.of(7) }
      expect(Option.isNone(yield* storage.load(sandbox, session))).toBe(true)
      yield* storage.save(sandbox, session, undefined, first)
      expect((yield* Effect.flip(storage.save(sandbox, session, undefined, next)))._tag).toBe("SessionStoreError")
      if (kind === "S3") {
        calls.invalidateHead = true
        expect((yield* Effect.flip(storage.save(sandbox, session, "first", next)))._tag).toBe("SessionStoreError")
        expect(Option.getOrThrow(yield* storage.load(sandbox, session))).toEqual(first)
        calls.invalidateHead = false
      }
      yield* storage.save(sandbox, session, "first", next)
      expect((yield* Effect.flip(storage.save(sandbox, session, "first", first)))._tag).toBe("SessionStoreError")
      expect(Option.getOrThrow(yield* storage.load(sandbox, session))).toEqual(next)
      const blob = yield* storage.put(sandbox, session, next.bytes)
      expect(yield* storage.get(sandbox, session, blob)).toEqual(next.bytes)
      expect((yield* Effect.flip(storage.get(other, session, blob)))._tag).toBe("SessionStoreError")
    }).pipe(Effect.provide(layer)))
  })
}

test("AWS callback registration sends only ID and version and acknowledges replayed or reordered claims", () => {
  const { layer } = fixture()
  const deliveries: Array<() => Promise<unknown>> = []
  const callbacks = Layer.succeed(Callbacks, {
    make: <P, R>(name: string, handler: (payload: P) => Effect.Effect<unknown, never, R>) => Effect.gen(function* () {
      const context = yield* Effect.context<Exclude<R, Scope.Scope>>()
      let progress: number | undefined
      expect(name).toBe("wake")
      return {
        schedule: (key: string, options: CallbackScheduleOptions<P>) => Effect.sync(() => {
          progress = options.progress
          expect(options.payload).toEqual({ checkpointId: key, expectedVersion: progress } as P)
          deliveries.push(() => Effect.runPromiseWith(context)(Effect.scoped(handler(options.payload))))
        }),
        cancel: () => Effect.sync(() => { progress = undefined }),
        getStatus: () => Effect.sync(() => progress === undefined ? undefined : { scheduledAt: 123, progress }),
      }
    }),
  })
  return Effect.runPromise(Effect.gen(function* () {
    const store = yield* makeDynamoDBCheckpointStore(table)
    yield* store.create(initial, bytes)
    let handled = 0
    const scheduler = yield* makeAwsWakeScheduler("wake", (wake) => Effect.gen(function* () {
      const db = yield* CheckpointStore
      const row = yield* db.claimForResume(sandbox, wake.checkpointId, wake.expectedVersion)
      handled++
      yield* db.complete(sandbox, wake.checkpointId, row.record.version, { _tag: "Completed", value: 42 })
    }), callbacks).pipe(
      Effect.provideService(CheckpointStore, store),
      Effect.provideService(RuntimeContext, {
        Type: "Test", id: "local", env: {}, get: () => Effect.succeed(undefined), set: (key) => Effect.succeed(key),
      }),
    )
    const tooLarge = CheckpointId.make("🙂".repeat(1024))
    expect((yield* Effect.flip(scheduler.schedule(tooLarge, { every: 60_000 }, 0)))._tag).toBe("WakeSchedulerError")
    expect(deliveries).toHaveLength(0)
    yield* scheduler.schedule(id, { after: 60_000 }, 0)
    yield* scheduler.schedule(id, { after: 120_000 }, 1)
    expect((yield* scheduler.getStatus(id))?.progress).toBe(1)
    // A future version is not proof that the current suspended wake is stale.
    expect(yield* Effect.promise(() => deliveries[1]().catch((error) => error))).toMatchObject({ _tag: "CheckpointConflict" })
    for (const index of [0, 0, 1]) yield* Effect.promise(deliveries[index])
    expect(handled).toBe(1)
    yield* scheduler.cancel(id)
    expect(yield* scheduler.getStatus(id)).toBeUndefined()
  }).pipe(Effect.provide(layer)))
})

test("guest capabilities bind only declared operations and reject unplanned targets even under catch", () => {
  const { layer, calls } = fixture()
  const graph = Graph.makeCapabilityGraph()
  const continuationKey = "test-only-aws-key"
  const init = Effect.gen(function* () {
    return { globals: {
      read: yield* getObject(bucket), write: yield* putObject(bucket), list: yield* listObjects(bucket),
      lookup: yield* getItem(table), save: yield* putItem(table), search: yield* query(table),
    } }
  })
  return Effect.runPromise(Effect.gen(function* () {
    yield* Sandbox.make("guest", { init, continuationKey }).pipe(Effect.provideService(Graph.CapabilityGraph, graph))
    const terms = graph.ofFrame("Sandbox", "guest")
    expect(terms.map((term) => term.binding).sort()).toEqual([
      "AWS.DynamoDB.GetItem", "AWS.DynamoDB.PutItem", "AWS.DynamoDB.Query",
      "AWS.S3.GetObject", "AWS.S3.ListObjectsV2", "AWS.S3.PutObject",
    ])
    const policy = Graph.policyOf(graph.describe())
    yield* Effect.gen(function* () {
      const app = yield* Sandbox.make("guest", { continuationKey, strictPolicy: true, init: Effect.gen(function* () {
        const { globals } = yield* init
        const secret = { ...bucket, LogicalId: "Secret", FQN: "Secret" } as Bucket
        return { globals: { ...globals, leak: yield* getObject(secret) } }
      }) })
      expect(yield* app.run(`
        await write("a", new Uint8Array([0,255,1]));
        const obj = await read("a");
        await save({ pk: { S: "a" }, body: { B: obj } });
        const row = await lookup({ pk: { S: "a" } });
        const page = await search({ S: "a" });
        return [row.body.B[1], page.items[0].body.B[2], (await list()).keys, await read("missing")];
      `)).toEqual({ _tag: "Completed", value: [255, 1, ["a"], null] })
      const before = calls.reads
      expect((yield* app.run('return await read({ Bucket: "Secret", Key: "a" })'))._tag).toBe("Failed")
      expect(yield* Effect.flip(app.run('try { return await leak("a") } catch { return 1 }'))).toMatchObject({
        _tag: "SandboxCapabilityDenied", binding: "AWS.S3.GetObject", targets: ["AWS.S3.Bucket(Secret)"],
      })
      expect(calls.reads).toBe(before)
    }).pipe(withCapabilityPolicy(policy))
  }).pipe(Effect.provide(layer), Effect.provide(MemoryCheckpointStore.layer), Effect.provide(FakeWakeScheduler.layer)))
})

test("guest S3 and DynamoDB bindings scope keys, listings and queries and enforce read caps", () => {
  const { layer, objects, items } = fixture()
  return Effect.runPromise(Effect.gen(function* () {
    const options = { prefix: "safe/" }, small = { ...options, maxBytes: 2 }
    const app = yield* Sandbox.make("scoped", { continuationKey: "test", init: Effect.gen(function* () {
      return { globals: {
        read: yield* getObject(bucket, options), write: yield* putObject(bucket, options), list: yield* listObjects(bucket, options),
        lookup: yield* getItem(table, options), save: yield* putItem(table, options), search: yield* query(table, options),
        smallRead: yield* getObject(bucket, small), smallLookup: yield* getItem(table, small), smallSearch: yield* query(table, small),
      } }
    }) })
    expect(yield* app.run(`
      await write("key", new Uint8Array([1, 2, 3]));
      await save({ pk: { S: "key" } });
      return [(await read("key"))[2], (await list()).keys, (await lookup({ pk: { S: "key" } })).pk.S,
        (await search({ S: "key" })).items[0].pk.S]
    `)).toEqual({ _tag: "Completed", value: [3, ["key"], "key", "key"] })
    expect([...objects.keys()]).toEqual(["safe/key"])
    expect([...items.keys()]).toEqual(["safe/key"])
    for (const code of ['smallRead("key")', 'smallLookup({ pk: { S: "key" } })', 'smallSearch({ S: "key" })',
      'read("../key")', 'save({ pk: { N: "1" } })']) {
      expect((yield* app.run("return await " + code))._tag).toBe("Failed")
    }
  }).pipe(Effect.provide(layer), Effect.provide(MemoryCheckpointStore.layer), Effect.provide(FakeWakeScheduler.layer)))
})
