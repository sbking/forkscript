import { GetItem } from "@alchemy.run/aws/DynamoDB/GetItem"
import { PutItem, type PutItemRequest } from "@alchemy.run/aws/DynamoDB/PutItem"
import { Query, type QueryRequest } from "@alchemy.run/aws/DynamoDB/Query"
import type { Table, TableProps } from "@alchemy.run/aws/DynamoDB/Table"
import { TransactWriteItems } from "@alchemy.run/aws/DynamoDB/TransactWriteItems"
import { UpdateItem } from "@alchemy.run/aws/DynamoDB/UpdateItem"
import { Effect, Option, Schema } from "effect"
import type { CheckpointStoreService } from "../checkpoint.js"
import { CheckpointConflict, CheckpointNotFound, CheckpointStoreError, SessionStoreError } from "../errors.js"
import { type CheckpointId, CheckpointRecord, type SandboxName, type SessionId } from "../schema.js"
import { claimTiming } from "../lease.js"
import type { SessionStorageService } from "../session.js"
import type { S3BlobStore } from "./s3.js"

export function checkpointTableProps(): TableProps {
  return {
    partitionKey: "pk", attributes: { pk: "S", rootId: "S" }, billingMode: "PAY_PER_REQUEST",
    globalSecondaryIndexes: [{
      indexName: "rootId", partitionKey: "rootId",
      projection: { ProjectionType: "INCLUDE", NonKeyAttributes: ["metadata", "status", "version", "leaseUntil", "input", "outcome"] },
    }],
  }
}

export interface DynamoDBStorageOptions {
  readonly blobs?: S3BlobStore
  readonly prefix?: string
}

type Item = PutItemRequest["Item"]
const key = (...parts: string[]) => ({ pk: { S: JSON.stringify(parts) } })
const checkpointKey = (sandbox: SandboxName, id: CheckpointId) => key("checkpoint", sandbox, id)
const absent = "attribute_not_exists(pk)"
const failure = (operation: string) => (cause: unknown) => new CheckpointStoreError({ operation, cause })
const missing = (checkpointId: CheckpointId) => new CheckpointNotFound({ checkpointId })

// Count UTF-8 names and values, with room for number encoding and bookkeeping.
// An independently named object keeps a losing conditional put from replacing
// the winner's bytes. Unreferenced objects can be reclaimed out of band.
function attach(item: Item, bytes: Uint8Array, options: DynamoDBStorageOptions, sandbox: SandboxName, id: string) {
  return Effect.gen(function* () {
    const overhead = new TextEncoder().encode(JSON.stringify(item)).length + 1024
    if (bytes.byteLength <= 256 * 1024 && overhead + bytes.byteLength <= 400 * 1024) return { ...item, bytes: { B: bytes } }
    if (!options.blobs) return yield* Effect.fail("Checkpoint or session exceeds DynamoDB item size")
    const blob = (options.prefix ?? "forkscript/blobs/") +
      [sandbox, id, crypto.randomUUID()].map(encodeURIComponent).join("/")
    yield* options.blobs.put(blob, bytes, { IfNoneMatch: "*" })
    return { ...item, blob: { S: blob } }
  })
}

function binary(item: Item, options: DynamoDBStorageOptions) {
  return Effect.gen(function* () {
    // Alchemy beta.88's fromAttributeValue does not handle scalar B.
    if (item.bytes?.B) return new Uint8Array(item.bytes.B)
    if (item.blob?.S && options.blobs) {
      const object = yield* options.blobs.get(item.blob.S)
      if (object) return object.bytes
    }
    return yield* Effect.fail("Missing binary checkpoint or session data")
  })
}

function attributes(record: CheckpointRecord): Item {
  const { sandbox, rootId, status, version } = record
  return {
    ...checkpointKey(sandbox, record.id),
    rootId: { S: JSON.stringify([sandbox, rootId]) },
    metadata: { S: JSON.stringify(record) }, status: { S: status }, version: { N: String(version) },
  }
}

const decode = Schema.decodeUnknownSync(CheckpointRecord)
function record(item: Item): CheckpointRecord {
  return decode({
    ...JSON.parse(item.metadata!.S!), status: item.status?.S, version: Number(item.version?.N),
    ...(item.leaseUntil?.N ? { leaseUntil: Number(item.leaseUntil.N) } : {}),
    ...(item.input?.S ? { input: JSON.parse(item.input.S) } : {}),
    ...(item.outcome?.S ? { outcome: JSON.parse(item.outcome.S) } : {}),
  })
}

type CheckpointBindings = GetItem | PutItem | UpdateItem | Query | TransactWriteItems

export function makeDynamoDBCheckpointStore(
  table: Table, options: DynamoDBStorageOptions = {},
): Effect.Effect<CheckpointStoreService, never, CheckpointBindings> {
  return Effect.gen(function* () {
    const get = yield* GetItem(table)
    const put = yield* PutItem(table)
    const update = yield* UpdateItem(table)
    const query = yield* Query(table)
    const transact = yield* TransactWriteItems(table)
    const read = (sandbox: SandboxName, id: CheckpointId) =>
      get({ Key: checkpointKey(sandbox, id), ConsistentRead: true }).pipe(
        Effect.map(({ Item }) => Item), Effect.mapError(failure("get")))
    const rejected = (sandbox: SandboxName, id: CheckpointId, expectedVersion: number) => Effect.gen(function* () {
      const item = yield* read(sandbox, id)
      if (!item) return yield* missing(id)
      const { status, version } = yield* Effect.try(() => record(item)).pipe(Effect.mapError(failure("inspect")))
      return yield* new CheckpointConflict({ checkpointId: id, expectedVersion, status, actualStatus: status, actualVersion: version })
    })
    const store: CheckpointStoreService = {
      create: (data, bytes) => Effect.gen(function* () {
        const row: CheckpointRecord = { ...data, status: "suspended", version: 0 }
        const Item = yield* attach(attributes(row), bytes, options, row.sandbox, row.id).pipe(Effect.mapError(failure("create")))
        yield* put({ Item, ConditionExpression: absent }).pipe(Effect.catch((cause) =>
          cause._tag === "ConditionalCheckFailedException" ? rejected(row.sandbox, row.id, 0)
            : Effect.fail(failure("create")(cause))))
        return row
      }),
      get: (sandbox, id) => Effect.gen(function* () {
        const item = yield* read(sandbox, id)
        if (!item) return Option.none()
        const row = yield* Effect.try(() => record(item)).pipe(Effect.mapError(failure("get")))
        const bytes = yield* binary(item, options).pipe(Effect.mapError(failure("get")))
        return Option.some({ record: row, bytes })
      }),
      exportBytes: (sandbox, id) => Effect.gen(function* () {
        const row = yield* store.get(sandbox, id)
        return Option.isSome(row) ? row.value : yield* missing(id)
      }),
      claimForResume: (sandbox, id, version, input, lease) => Effect.gen(function* () {
        // Resolve external bytes before the CAS so a transient S3 failure
        // cannot strand an otherwise resumable checkpoint in running.
        const before = options.blobs ? yield* store.exportBytes(sandbox, id) : undefined
        const { now, leaseMs } = yield* claimTiming(lease)
        const { Attributes } = yield* update({
          Key: checkpointKey(sandbox, id), ReturnValues: "ALL_NEW",
          ConditionExpression: "#version = :expected AND (#status = :suspended OR (#status = :running AND #lease <= :now))",
          UpdateExpression: "SET #status = :running, #version = :next, #lease = :until" + (input === undefined ? "" : ", #input = :input"),
          ExpressionAttributeNames: {
            "#status": "status", "#version": "version", "#lease": "leaseUntil", ...(input === undefined ? {} : { "#input": "input" }),
          },
          ExpressionAttributeValues: {
            ":now": { N: String(now) }, ":until": { N: String(now + leaseMs) },
            ":suspended": { S: "suspended" }, ":running": { S: "running" },
            ":expected": { N: String(version) }, ":next": { N: String(version + 1) },
            ...(input === undefined ? {} : { ":input": { S: JSON.stringify(input) } }),
          },
        }).pipe(Effect.catch((cause) => cause._tag === "ConditionalCheckFailedException"
          ? rejected(sandbox, id, version) : Effect.fail(failure("claim")(cause))))
        if (!Attributes) return yield* failure("claim")("Missing ALL_NEW")
        const row = yield* Effect.try(() => record(Attributes)).pipe(Effect.mapError(failure("claim")))
        const bytes = before?.bytes ?? (yield* binary(Attributes, options).pipe(Effect.mapError(failure("claim"))))
        return { record: row, bytes }
      }),
      createForkChild: (sandbox, parentId, child) => Effect.gen(function* () {
        const parent = yield* read(sandbox, parentId)
        if (!parent) return yield* missing(parentId)
        if (parent.status?.S === "aborted") return yield* rejected(sandbox, parentId, 0)
        if (child.id === parentId) return yield* rejected(sandbox, child.id, 0)
        const { rootId, effect, payload, limits, location } =
          yield* Effect.try(() => record(parent)).pipe(Effect.mapError(failure("fork")))
        const bytes = yield* binary(parent, options).pipe(Effect.mapError(failure("fork")))
        const row: CheckpointRecord = {
          ...child, sandbox, parentId, rootId, effect, limits, status: "running", version: 0,
          ...(payload === undefined ? {} : { payload }), ...(location ? { location } : {}),
        }
        const Item = parent.blob?.S ? { ...attributes(row), blob: parent.blob }
          : yield* attach(attributes(row), bytes, options, row.sandbox, row.id).pipe(Effect.mapError(failure("fork")))
        const Table = table.LogicalId
        yield* transact({ TransactItems: [
          { ConditionCheck: {
            Table, Key: checkpointKey(sandbox, parentId), ConditionExpression: "attribute_exists(pk) AND #status <> :aborted",
            ExpressionAttributeNames: { "#status": "status" }, ExpressionAttributeValues: { ":aborted": { S: "aborted" } },
          } },
          { Put: { Table, Item, ConditionExpression: absent } },
        ] }).pipe(Effect.catch((cause) => {
          if (cause._tag === "TransactionCanceledException") {
            const reasons = cause.CancellationReasons
            if (reasons?.[0]?.Code === "ConditionalCheckFailed") return rejected(sandbox, parentId, 0)
            if (reasons?.[1]?.Code === "ConditionalCheckFailed") return rejected(sandbox, child.id, 0)
          }
          return Effect.fail(failure("fork")(cause))
        }))
        return { record: row, bytes }
      }),
      complete: (sandbox, id, version, outcome) => Effect.gen(function* () {
        const status = outcome._tag === "Failed" ? "failed" : outcome._tag === "Aborted" ? "aborted" : "completed"
        yield* update({
          Key: checkpointKey(sandbox, id),
          ConditionExpression: "#status = :running AND #version = :expected",
          UpdateExpression: "SET #status = :status, #version = :next, #outcome = :outcome REMOVE #lease",
          ExpressionAttributeNames: { "#status": "status", "#version": "version", "#outcome": "outcome", "#lease": "leaseUntil" },
          ExpressionAttributeValues: {
            ":running": { S: "running" }, ":expected": { N: String(version) }, ":next": { N: String(version + 1) },
            ":status": { S: status }, ":outcome": { S: JSON.stringify(outcome) },
          },
        }).pipe(Effect.catch((cause) => cause._tag === "ConditionalCheckFailedException"
          ? rejected(sandbox, id, version) : Effect.fail(failure("complete")(cause))))
      }),
      listTree: (sandbox, rootId) => Effect.gen(function* () {
        const records: CheckpointRecord[] = []
        let cursor: QueryRequest["ExclusiveStartKey"]
        do {
          const page = yield* query({
            IndexName: "rootId", KeyConditionExpression: "#root = :root",
            ExpressionAttributeNames: { "#root": "rootId" },
            ExpressionAttributeValues: { ":root": { S: JSON.stringify([sandbox, rootId]) } },
            ExclusiveStartKey: cursor,
          })
          for (const item of page.Items ?? []) records.push(yield* Effect.try(() => record(item)))
          cursor = page.LastEvaluatedKey
        } while (cursor && Object.keys(cursor).length)
        return records
      }).pipe(Effect.mapError(failure("listTree"))),
    }
    return store
  })
}

export function makeDynamoDBSessionStorage(
  table: Table, options: DynamoDBStorageOptions = {},
): Effect.Effect<SessionStorageService, never, GetItem | PutItem> {
  return Effect.gen(function* () {
    const get = yield* GetItem(table)
    const put = yield* PutItem(table)
    const error = (sessionId: SessionId, operation: string) => (cause: unknown) =>
      new SessionStoreError({ sessionId, operation, cause })
    const storage: SessionStorageService = {
      load: (sandbox, id) => Effect.gen(function* () {
        const { Item } = yield* get({ Key: key("session", sandbox, id), ConsistentRead: true })
        if (!Item) return Option.none()
        if (Item.runId?.S === undefined) return yield* Effect.fail("Missing run ID")
        return Option.some({ runId: Item.runId.S, bytes: yield* binary(Item, options) })
      }).pipe(Effect.mapError(error(id, "load"))),
      save: (sandbox, id, previous, next) => Effect.gen(function* () {
        const Item = yield* attach({ ...key("session", sandbox, id), runId: { S: next.runId } }, next.bytes, options, sandbox, id)
        yield* put({
          Item, ...(previous === undefined ? { ConditionExpression: absent } : {
            ConditionExpression: "#run = :previous", ExpressionAttributeNames: { "#run": "runId" },
            ExpressionAttributeValues: { ":previous": { S: previous } },
          }),
        })
      }).pipe(Effect.mapError(error(id, "save"))),
      put: (sandbox, id, bytes) => Effect.gen(function* () {
        const blob = crypto.randomUUID()
        const Item = yield* attach(key("blob", sandbox, id, blob), bytes, options, sandbox, id)
        yield* put({ Item, ConditionExpression: absent })
        return blob
      }).pipe(Effect.mapError(error(id, "put"))),
      get: (sandbox, id, blob) => Effect.gen(function* () {
        const { Item } = yield* get({ Key: key("blob", sandbox, id, blob), ConsistentRead: true })
        if (!Item) return yield* Effect.fail("Missing blob")
        return yield* binary(Item, options)
      }).pipe(Effect.mapError(error(id, "get"))),
    }
    return storage
  })
}
