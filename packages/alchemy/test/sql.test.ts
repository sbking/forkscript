import { exerciseLease } from "./lease.js"
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { expect, test } from "bun:test"
import { applyAlchemyFormat, migrationError, type SqlExecutor } from "@alchemy.run/sql/Migrations"
import { Effect, Option, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"
import { classifySqliteError, SqlError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import { BranchId, CheckpointId, RootId, SandboxName, SessionId } from "../src/schema.js"
import {
  fromSqlBytes, makeSqlCheckpointStore, makeSqlSessionStorage, sqlMigrations, sqlStatements, toSqlBytes,
} from "../src/sql/index.js"

const sandbox = SandboxName.make("test"), other = SandboxName.make("other")
const id = CheckpointId.make("p"), rootId = RootId.make(id)
const initial = {
  sandbox, id, rootId, branchId: BranchId.make("original"), createdAt: 123, limits: { timeoutMs: 123 },
  effect: "ask", payload: { value: "an apple" }, timing: { after: 30 }, location: { line: 2, column: 4 },
}
const bytes = Uint8Array.of(0, 255, 192, 128, 254)
const sqlite = { dialect: "sqlite", tablePrefix: "spec_" } as const

// Exercise the real Effect statement compiler and execution paths on bun:sqlite.
// The MySQL double returns [] on execute and a ResultSetHeader only on executeRaw.
function withSql<A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>, mysql = false) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const db = new Database(":memory:", { strict: true })
    yield* Effect.addFinalizer(() => Effect.sync(() => db.close()))
    const query = (text: string, params: readonly unknown[]) => Effect.try({
      try: () => {
        if (!mysql && /^(BEGIN|COMMIT|ROLLBACK)/i.test(text.trim())) throw new Error("D1 transaction")
        return db.query(text).all(...params as SQLQueryBindings[])
      },
      catch: (cause) => new SqlError({ reason: classifySqliteError(cause) }),
    })
    const connection: Connection = {
      execute: query, executeUnprepared: query,
      executeRaw: (text, params) => Effect.try({ try: () => {
        if (!mysql) throw new Error("Unexpected raw query")
        expect(text).not.toContain("RETURNING")
        for (const value of params) if (value instanceof Uint8Array) expect(Buffer.isBuffer(value)).toBe(true)
        return { affectedRows: db.query(text).run(...params as SQLQueryBindings[]).changes }
      }, catch: (cause) => new SqlError({ reason: classifySqliteError(cause) }) }),
      executeStream: () => Stream.die("unused"),
      executeValues: () => Effect.die("unused"), executeValuesUnprepared: () => Effect.die("unused"),
    }
    const client = yield* SqlClient.make({
      acquirer: Effect.succeed(connection), compiler: Statement.makeCompilerSqlite(),
      driver: mysql ? "mysql2" : "sqlite", spanAttributes: [],
    }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make))
    const [migration] = yield* Effect.promise(() => sqlMigrations(sqlite))
    expect(migration.hash).toBe(new Bun.CryptoHasher("sha256").update(migration.sql).digest("hex"))
    const executor: SqlExecutor = {
      dialect: "sqlite",
      query: (text, params) => client.unsafe<Record<string, unknown>>(text, params).pipe(
        Effect.map((rows) => [...rows]), Effect.mapError(migrationError("query"))),
      batch: (statements) => Effect.try({
        try: db.transaction(() => { for (const statement of statements) db.run(statement) }),
        catch: migrationError("batch"),
      }),
    }
    const migrate = applyAlchemyFormat({ executor, table: "__alchemy_migrations", records: [migration] })
    yield* migrate
    yield* migrate
    expect(yield* client`SELECT name FROM __alchemy_migrations`).toEqual([{ name: migration.name }])
    return yield* effect.pipe(Effect.provideService(SqlClient.SqlClient, client))
  })))
}

test("SQL stores preserve immutable fork bytes, branch metadata and sandbox isolation", () =>
  withSql(Effect.gen(function* () {
    const store = yield* makeSqlCheckpointStore(sqlite)
    const original = yield* store.create(initial, bytes)
    expect((yield* Effect.flip(store.create(initial, new Uint8Array())))._tag).toBe("CheckpointConflict")
    expect(Option.isNone(yield* store.get(other, id))).toBe(true)
    const child = (name: string) => ({
      id: CheckpointId.make(name), branchId: BranchId.make(name), input: null, label: name, createdAt: 456,
    })
    expect((yield* Effect.flip(store.createForkChild(other, id, child("a"))))._tag).toBe("CheckpointNotFound")
    const first = yield* store.createForkChild(sandbox, id, child("a"))
    expect(first.bytes).toEqual(bytes)
    first.bytes.fill(0)
    expect(first.record).toEqual({
      ...child("a"), sandbox, parentId: id, rootId, limits: initial.limits, location: initial.location,
      effect: initial.effect, payload: initial.payload, status: "running", version: 0,
    })
    yield* store.complete(sandbox, first.record.id, 0, { _tag: "Aborted", reason: "stop" })
    expect((yield* Effect.flip(store.createForkChild(sandbox, id, child("a"))))._tag).toBe("CheckpointConflict")
    yield* store.createForkChild(sandbox, id, child("b"))
    expect(yield* store.exportBytes(sandbox, id)).toEqual({ record: original, bytes })
    expect((yield* Effect.flip(store.complete(sandbox, id, 0, { _tag: "Aborted" })))._tag).toBe("CheckpointConflict")
    expect((yield* Effect.flip(store.claimForResume(sandbox, id, 1)))._tag).toBe("CheckpointConflict")
    const claims = yield* Effect.all([1, 2].map((v) => Effect.result(store.claimForResume(sandbox, id, 0, v))),
      { concurrency: "unbounded" })
    expect(claims.filter((c) => c._tag === "Success")).toHaveLength(1)
    expect(yield* Effect.flip(store.claimForResume(sandbox, id, 0))).toMatchObject({
      _tag: "CheckpointConflict", status: "running", actualVersion: 1,
    })
    yield* store.complete(sandbox, id, 1, { _tag: "Completed", value: 9 })
    const after = yield* store.exportBytes(sandbox, id)
    expect(after.bytes).toEqual(bytes)
    expect(after.record).toMatchObject({ status: "completed", version: 2, outcome: { _tag: "Completed", value: 9 } })
    expect([1, 2]).toContain(after.record.input as number)
    expect((yield* store.createForkChild(sandbox, id, child("c"))).record.outcome).toBeUndefined()
    expect(yield* Effect.flip(store.createForkChild(sandbox, first.record.id, child("grandchild"))))
      .toMatchObject({ _tag: "CheckpointConflict", actualStatus: "aborted" })
    yield* store.createForkChild(sandbox, child("b").id, child("grandchild"))
    expect((yield* store.exportBytes(sandbox, child("grandchild").id)).bytes).toEqual(bytes)
    const client = yield* SqlClient.SqlClient
    expect(yield* client`SELECT id FROM spec_checkpoints WHERE snapshot IS NOT NULL`).toEqual([{ id }])
    yield* store.create({ ...initial, sandbox: other }, bytes)
    expect(yield* store.listTree(sandbox, rootId)).toHaveLength(5)
    expect(yield* store.listTree(other, rootId)).toHaveLength(1)
    yield* exerciseLease(store)
  })))

for (const dialect of ["sqlite", "mysql"] as const) {
  test(dialect + " session CAS preserves winning turn and scoped cold blobs", () =>
    withSql(Effect.gen(function* () {
      const storage = yield* makeSqlSessionStorage({ ...sqlite, dialect })
      const session = SessionId.make("s")
      const saved = { runId: "first", bytes }
      expect(Option.isNone(yield* storage.load(sandbox, session))).toBe(true)
      yield* storage.save(sandbox, session, undefined, saved)
      expect((yield* Effect.flip(storage.save(sandbox, session, undefined, saved)))._tag).toBe("SessionStoreError")
      const next = { runId: "second", bytes: Uint8Array.of(0, 2) }
      yield* storage.save(sandbox, session, "first", next)
      expect((yield* Effect.flip(storage.save(sandbox, session, "first", saved)))._tag).toBe("SessionStoreError")
      expect(Option.getOrThrow(yield* storage.load(sandbox, session))).toEqual(next)
      const key = yield* storage.put(sandbox, session, bytes)
      expect(yield* storage.get(sandbox, session, key)).toEqual(bytes)
      expect((yield* Effect.flip(storage.get(other, session, key)))._tag).toBe("SessionStoreError")
    }), dialect === "mysql"))
}

test("MySQL reads affectedRows for claims, forks and completion", () =>
  withSql(Effect.gen(function* () {
    const store = yield* makeSqlCheckpointStore({ ...sqlite, dialect: "mysql" })
    yield* store.create(initial, bytes)
    const claimed = yield* store.claimForResume(sandbox, id, 0)
    expect(claimed.bytes).toEqual(bytes)
    expect(claimed.record.status).toBe("running")
    expect((yield* Effect.flip(store.claimForResume(sandbox, id, 0)))._tag).toBe("CheckpointConflict")
    yield* store.complete(sandbox, id, 1, { _tag: "Aborted" })
    expect((yield* Effect.flip(store.complete(sandbox, id, 1, { _tag: "Aborted" })))._tag).toBe("CheckpointConflict")
    expect(yield* Effect.flip(store.createForkChild(sandbox, id, { ...initial, id: CheckpointId.make("child") })))
      .toMatchObject({ _tag: "CheckpointConflict", actualStatus: "aborted" })
  }), true))

test("dialect DDL, BYTEA, Buffer slices, libSQL and D1 BLOBs", () => {
  expect(sqlStatements({ dialect: "pg" }).join(" ")).toContain("snapshot BYTEA")
  expect(sqlStatements({ dialect: "mysql" })[0]).toContain("INDEX forkscript_checkpoints_root (sandbox, root_id)")
  expect(() => sqlStatements({ dialect: "pg", tablePrefix: "a;DROP " })).toThrow()
  expect(fromSqlBytes(toSqlBytes(bytes, "pg"))).toEqual(bytes)
  expect(Buffer.isBuffer(toSqlBytes(bytes, "mysql"))).toBe(true)
  expect(fromSqlBytes(Buffer.from([2, 3, 4]).subarray(1, 2))).toEqual(Uint8Array.of(3))
  expect(fromSqlBytes(bytes.buffer)).toEqual(bytes)
  expect(fromSqlBytes([...bytes])).toEqual(bytes)
  expect(() => fromSqlBytes([256])).toThrow()
  expect(() => fromSqlBytes("text")).toThrow()
})
