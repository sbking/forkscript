import { GetItem } from "@alchemy.run/aws/DynamoDB/GetItem"
import { PutItem } from "@alchemy.run/aws/DynamoDB/PutItem"
import { Query } from "@alchemy.run/aws/DynamoDB/Query"
import type { Table } from "@alchemy.run/aws/DynamoDB/Table"
import type { Bucket } from "@alchemy.run/aws/S3/Bucket"
import type { GetObject } from "@alchemy.run/aws/S3/GetObject"
import { ListObjectsV2 } from "@alchemy.run/aws/S3/ListObjectsV2"
import { PutObject } from "@alchemy.run/aws/S3/PutObject"
import { Effect, Schema as S } from "effect"
import { Host } from "forkscript/effect"
import { type GuestStorageOptions, readLimit } from "../guest-storage.js"
import { bindS3Read } from "./s3.js"

// Resolve exactly one native operation per exported capability at Sandbox init.
// Never forward a guest request object, client, stream or provider error.
function guest<A>(schema: S.Codec<A, unknown>, invoke: (args: A) => Effect.Effect<unknown, unknown>): Host.Fn<never> {
  const decode = S.decodeUnknownEffect(schema, { onExcessProperty: "error" })
  return Host.fn((args) => decode(args).pipe(
    Effect.mapError(() => Host.fail("InvalidRequest", "Invalid AWS operation arguments")),
    Effect.flatMap((value) => invoke(value).pipe(
      Effect.mapError(() => Host.fail("AwsOperationFailed", "AWS operation failed")))),
  ), { type: "async" })
}

// S3 requests pass through URL encoders. Reject dot segments before
// concatenating so a normalized request can never escape its prefix.
function objectKey(prefix: string, key: string) {
  return key.split("/").some((part) => part === "." || part === "..")
    ? Effect.fail("Invalid key") : Effect.succeed(prefix + key)
}

/** getObject(key) returns Uint8Array or null. */
export function getObject(bucket: Bucket, options: GuestStorageOptions = {}): Effect.Effect<Host.Fn<never>, never, GetObject> {
  const prefix = options.prefix ?? ""
  return Effect.map(bindS3Read(bucket, readLimit(options)), (read) =>
    guest(S.Tuple([S.NonEmptyString]), ([key]) => Effect.gen(function* () {
      const object = yield* read(yield* objectKey(prefix, key))
      return object?.bytes ?? null
    })))
}

export function putObject(bucket: Bucket, options: GuestStorageOptions = {}): Effect.Effect<Host.Fn<never>, never, PutObject> {
  const prefix = options.prefix ?? ""
  return Effect.map(PutObject(bucket), (write) =>
    guest(S.Tuple([S.NonEmptyString, S.Uint8Array]), ([key, Body]) =>
      Effect.flatMap(objectKey(prefix, key), (Key) => Effect.asVoid(write({ Key, Body })))))
}

/** listObjects(prefix?, cursor?) returns one bounded page. */
export function listObjects(bucket: Bucket, options: GuestStorageOptions = {}): Effect.Effect<Host.Fn<never>, never, ListObjectsV2> {
  const prefix = options.prefix ?? "", limit = readLimit(options)
  return Effect.map(ListObjectsV2(bucket), (list) =>
    guest(S.Tuple([S.optionalKey(S.String), S.optionalKey(S.String)]), ([relative = "", ContinuationToken]) =>
      Effect.gen(function* () {
        const Prefix = prefix + relative
        const page = yield* list({ Prefix, ContinuationToken, MaxKeys: 100 })
        const keys = (page.Contents ?? []).flatMap(({ Key }) => Key?.startsWith(Prefix) ? [Key.slice(prefix.length)] : [])
        return yield* bounded({ keys, cursor: page.NextContinuationToken ?? null }, limit)
      })))
}

// S3 pages and DynamoDB items/pages are already provider-bounded. Count
// binary values directly instead of expanding them to JSON byte indices.
function bounded<A>(value: A, limit: number) {
  let binary = 0
  const json = JSON.stringify(value, (_, field: unknown) => {
    if (!(field instanceof Uint8Array)) return field
    binary += field.byteLength
    return null
  })
  return binary + new TextEncoder().encode(json).length > limit
    ? Effect.fail("Storage read limit exceeded") : Effect.succeed(value)
}

// Use DynamoDB's scalar attribute notation so decimal strings and bytes are lossless.
const scalar = S.Union([S.Struct({ S: S.String }), S.Struct({ N: S.String }), S.Struct({ B: S.Uint8Array })])
const key = S.Record(S.String, scalar)
const item = S.Record(S.String, S.Union([scalar, S.Struct({ BOOL: S.Boolean }), S.Struct({ NULL: S.Literal(true) })]))

export interface GuestTableOptions extends GuestStorageOptions {
  /** The table's string partition key. Defaults to pk. */
  readonly partitionKey?: string
}

function tableScope({ partitionKey = "pk", prefix = "" }: GuestTableOptions) {
  function scope<T extends Record<string, unknown>>(row: T) {
    if (!prefix) return Effect.succeed(row)
    const key = row[partitionKey]
    if (!S.is(S.Struct({ S: S.String }))(key)) return Effect.fail("Expected a string partition key")
    return Effect.succeed({ ...row, [partitionKey]: { S: prefix + key.S } })
  }
  function relative<T extends Record<string, unknown>>(row: T) {
    if (!prefix) return row
    const key = row[partitionKey]
    if (!S.is(S.Struct({ S: S.String }))(key) || !key.S.startsWith(prefix)) return undefined
    return { ...row, [partitionKey]: { S: key.S.slice(prefix.length) } }
  }
  return { partitionKey, scope, relative }
}

export function getItem(table: Table, options: GuestTableOptions = {}): Effect.Effect<Host.Fn<never>, never, GetItem> {
  const { scope, relative } = tableScope(options), limit = readLimit(options)
  return Effect.map(GetItem(table), (read) =>
    guest(S.Tuple([key]), ([raw]) => Effect.gen(function* () {
      const { Item } = yield* read({ Key: yield* scope(raw) })
      return Item ? yield* bounded(relative(Item) ?? null, limit) : null
    })))
}

export function putItem(table: Table, options: GuestTableOptions = {}): Effect.Effect<Host.Fn<never>, never, PutItem> {
  const { scope } = tableScope(options)
  return Effect.map(PutItem(table), (write) =>
    guest(S.Tuple([item]), ([raw]) => Effect.flatMap(scope(raw), (Item) => Effect.asVoid(write({ Item })))))
}

/** query(partitionValue, cursor?) uses a host-selected partition key and no guest expressions. */
export function query(table: Table, options: string | GuestTableOptions = {}): Effect.Effect<Host.Fn<never>, never, Query> {
  const config = typeof options === "string" ? { partitionKey: options } : options
  const { partitionKey, scope, relative } = tableScope(config), limit = readLimit(config)
  return Effect.map(Query(table), (read) =>
    guest(S.Tuple([scalar, S.optionalKey(key)]), ([value, cursor]) => Effect.gen(function* () {
      const partition = yield* scope({ [partitionKey]: value })
      const page = yield* read({
        KeyConditionExpression: "#pk = :pk", ExpressionAttributeNames: { "#pk": partitionKey },
        ExpressionAttributeValues: { ":pk": partition[partitionKey] }, Limit: 100,
        ExclusiveStartKey: cursor && (yield* scope(cursor)),
      })
      return yield* bounded({
        items: (page.Items ?? []).map(relative).filter((row) => row !== undefined),
        cursor: page.LastEvaluatedKey ? relative(page.LastEvaluatedKey) ?? null : null,
      }, limit)
    })))
}
