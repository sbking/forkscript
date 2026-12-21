import { exerciseLease } from "./lease.js"
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { expect, test } from "bun:test"
import type * as CF from "@cloudflare/workers-types"
import { dispatchAlarmCallbacks, initializeAlarmCallbacks } from "@alchemy.run/cloudflare/Workers/AlarmCallback"
import { DurableObjectState, fromDurableObjectState, type NativeDurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState"
import { PreparedStatement, type QueryDatabaseClient } from "@alchemy.run/cloudflare/D1/QueryDatabase"
import type { ReadWriteBucketClient } from "@alchemy.run/cloudflare/R2/ReadWriteBucket"
import type { ReadWriteNamespaceClient } from "@alchemy.run/cloudflare/KV/ReadWriteNamespace"
import type { AIClient } from "@alchemy.run/cloudflare/Workers/AI"
import type { WriteQueueClient } from "@alchemy.run/cloudflare/Queues/WriteQueue"
import * as Graph from "alchemy/CapabilityGraph"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect, Layer, Option, Stream } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import {
  BranchId, CheckpointId, type CheckpointStoreService, mintWebhookToken, RootId,
  type RunOutcome, Sandbox, SandboxName, SessionId, SessionStorage, type SessionStorageService, WakeScheduler,
} from "../src/index.js"
import {
  aiRun, d1Query, deriveSandboxKeys, kvGet, kvPut, makeD1CheckpointStore, makeD1SessionStorage,
  makeDurableObjectCheckpointStore, makeDurableObjectRuntimeLayers, makeDurableObjectSessionStorage,
  makeKVSessionStorage, makeR2CheckpointBlobStore, makeR2SessionStorage, queueSend, r2Get, r2Put,
} from "../src/cloudflare/index.js"
import { FakeWakeScheduler, MemoryCheckpointStore } from "../src/testing/index.js"

const runtime = {
  Type: "Test", id: "local", env: {}, get: () => Effect.succeed(undefined), set: (key: string) => Effect.succeed(key),
}
const run = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(RuntimeContext, runtime)))
const sandbox = SandboxName.make("test")
const other = SandboxName.make("other")
const id = CheckpointId.make("example")
const session = SessionId.make("turn")
const data = {
  sandbox, id, branchId: BranchId.make("a"), rootId: RootId.make(id), createdAt: 1,
  effect: "test", limits: { maxValueDepth: 3 }, payload: null,
}
const continuationKey = "test-only-key"
const bytes = Uint8Array.of(0, 1, 255)
function suspended(outcome: RunOutcome) {
  if (outcome._tag !== "Suspended") throw new Error(JSON.stringify(outcome))
  return outcome
}

function rows(db: Database, query: string, params: SQLQueryBindings[], numeric: boolean) {
  const values = params.map((p) => p instanceof ArrayBuffer ? new Uint8Array(p) : p)
  const results = db.query<Record<string, unknown>, SQLQueryBindings[]>(query).all(...values)
  return results.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [
    key, value instanceof Uint8Array ? (numeric ? Array.from(value) : new Uint8Array(value).buffer) : value,
  ])))
}

// Use Alchemy's actual storage wrapper and callback registry. Only the native
// workerd boundary is simulated, including transactional alarm rollback.
function durable() {
  const db = new Database(":memory:")
  const trace: string[][] = []
  let alarm: number | null = null
  let failAlarm = false
  let active: string[] | undefined
  const storage = {
    sql: {
      exec(query: string, ...params: SQLQueryBindings[]) {
        active?.push(query)
        if (query.includes(";")) {
          db.exec(query)
          return
        }
        const result = rows(db, query, params, false)
        const written = db.query<{ n: number }, []>("SELECT changes() AS n").get()!.n
        return { rowsWritten: written, toArray: () => result, one: () => {
          if (result.length !== 1) throw new Error("Expected one row")
          return result[0]
        } }
      },
    },
    async transaction<A>(body: (txn: object) => Promise<A>) {
      const previous = alarm
      const outer = active
      active = []
      trace.push(active)
      db.exec("SAVEPOINT test_tx")
      try {
        const result = await body({})
        db.exec("RELEASE test_tx")
        return result
      } catch (error) {
        db.exec("ROLLBACK TO test_tx; RELEASE test_tx")
        alarm = previous
        throw error
      } finally {
        active = outer
      }
    },
    transactionSync: (body: () => void) => db.transaction(body)(),
    sync: async () => {},
    setAlarm: async (at: number) => {
      active?.push("setAlarm")
      alarm = at
      if (failAlarm) throw new Error("alarm write failed")
    },
    deleteAlarm: async () => { alarm = null },
  }
  const raw = { storage } as unknown as CF.DurableObjectState
  const state = fromDurableObjectState(raw as unknown as NativeDurableObjectState)
  return { state, raw, db, trace, alarm: () => alarm, fail: (value: boolean) => { failAlarm = value } }
}

// Alchemy builds the native statements, then D1 executes the entire batch
// atomically and returns numeric arrays for blobs.
function d1() {
  const db = new Database(":memory:")
  const batches: string[][] = []
  const native = {
    prepare(query: string) {
      return { query, params: [], bind: (...params: SQLQueryBindings[]) => ({ query, params }) }
    },
  } as unknown as CF.D1Database
  const raw = Effect.succeed(native)
  const client = {
    raw, prepare: (sql: string) => new PreparedStatement(sql, [], raw),
    batch: (statements: PreparedStatement[]) => Effect.sync(() => db.transaction(() => {
      const queries = statements.map((stmt) => stmt._build(native) as unknown as { query: string; params: SQLQueryBindings[] })
      batches.push(queries.map((stmt) => stmt.query))
      return queries.map(({ query, params }) => ({ success: true, results: rows(db, query, params, true) }))
    })()),
  } as unknown as QueryDatabaseClient
  return { client, batches, db }
}

function exerciseCheckpoints(store: CheckpointStoreService) {
  return Effect.gen(function* () {
    const source = bytes.slice()
    yield* store.create(data, source)
    source.fill(0)
    expect((yield* Effect.flip(store.create(data, source)))._tag).toBe("CheckpointConflict")
    expect(Option.isNone(yield* store.get(other, id))).toBe(true)
    expect((yield* Effect.flip(store.claimForResume(other, id, 0)))._tag).toBe("CheckpointNotFound")
    const child = { id: CheckpointId.make("fork"), branchId: BranchId.make("b"), createdAt: 2, label: "x", input: null }
    expect((yield* Effect.flip(store.createForkChild(other, id, child)))._tag).toBe("CheckpointNotFound")
    const fork = yield* store.createForkChild(sandbox, id, child)
    expect(fork.bytes).toEqual(bytes)
    expect(fork.record).toMatchObject({ ...child, status: "running", parentId: id, limits: data.limits, payload: null })
    expect((yield* Effect.flip(store.createForkChild(sandbox, id, child)))._tag).toBe("CheckpointConflict")
    fork.bytes.fill(0)
    const next = yield* store.createForkChild(sandbox, child.id, { ...child, id: CheckpointId.make("grandchild") })
    expect(next.bytes).toEqual(bytes)
    expect(next.record.parentId).toBe(child.id)
    expect((yield* store.exportBytes(sandbox, id)).record.status).toBe("suspended")
    expect(yield* Effect.flip(store.claimForResume(sandbox, id, 1))).toMatchObject({
      _tag: "CheckpointConflict", status: "suspended", actualVersion: 0,
    })
    const claimed = yield* store.claimForResume(sandbox, id, 0, false)
    expect(claimed).toMatchObject({ record: { version: 1, input: false, status: "running" }, bytes })
    expect((yield* Effect.flip(store.claimForResume(sandbox, id, 0)))._tag).toBe("CheckpointConflict")
    const outcome = { _tag: "Completed", value: "done" } as const
    expect((yield* Effect.flip(store.complete(sandbox, id, 0, outcome)))._tag).toBe("CheckpointConflict")
    yield* store.complete(sandbox, id, 1, outcome)
    expect((yield* store.exportBytes(sandbox, id)).record).toMatchObject({ version: 2, outcome, status: "completed" })
    expect(yield* store.listTree(other, data.rootId)).toEqual([])
    expect(yield* store.listTree(sandbox, data.rootId)).toHaveLength(3)
    yield* store.complete(sandbox, child.id, 0, { _tag: "Aborted" })
    expect(yield* Effect.flip(store.createForkChild(sandbox, child.id, { ...child, id: CheckpointId.make("blocked") })))
      .toMatchObject({ _tag: "CheckpointConflict", actualStatus: "aborted" })
  })
}

function exerciseSessions(store: SessionStorageService) {
  return Effect.gen(function* () {
    const first = { runId: "first", bytes }
    const next = { runId: "next", bytes: Uint8Array.of(99) }
    expect(Option.isNone(yield* store.load(sandbox, session))).toBe(true)
    expect((yield* Effect.flip(store.save(sandbox, session, "missing", first)))._tag).toBe("SessionStoreError")
    yield* store.save(sandbox, session, undefined, first)
    expect((yield* Effect.flip(store.save(sandbox, session, undefined, next)))._tag).toBe("SessionStoreError")
    expect(Option.getOrThrow(yield* store.load(sandbox, session))).toEqual(first)
    yield* store.save(sandbox, session, first.runId, next)
    expect((yield* Effect.flip(store.save(sandbox, session, first.runId, first)))._tag).toBe("SessionStoreError")
    expect(Option.getOrThrow(yield* store.load(sandbox, session))).toEqual(next)
    expect(Option.isNone(yield* store.load(other, session))).toBe(true)
    const key = yield* store.put(sandbox, session, bytes)
    expect(yield* store.get(sandbox, session, key)).toEqual(bytes)
    expect((yield* Effect.flip(store.get(other, session, key)))._tag).toBe("SessionStoreError")
  })
}

test("DO transactions guard claims and share immutable fork bytes, session CAS preserves committed state", () =>
  run(Effect.gen(function* () {
    const { state, db, trace } = durable()
    yield* exerciseCheckpoints(yield* makeDurableObjectCheckpointStore(state))
    yield* exerciseSessions(yield* makeDurableObjectSessionStorage(state))
    expect(db.query("SELECT count(bytes) AS n FROM forkscript_checkpoints").get()).toEqual({ n: 1 })
    yield* exerciseLease(yield* makeDurableObjectCheckpointStore(state))
    expect(trace.some((queries) => queries.some((q) => q.includes("SET status = 'running'")))).toBe(true)
  })))

test("D1 batches conditional transitions and converts numeric BLOB arrays", () =>
  run(Effect.gen(function* () {
    const { client, batches } = d1()
    yield* exerciseCheckpoints(yield* makeD1CheckpointStore(client))
    yield* exerciseSessions(yield* makeD1SessionStorage(client))
    yield* exerciseLease(yield* makeD1CheckpointStore(client))
    expect(batches.some(([write, read]) => write.includes("SET status = 'running'") &&
      write.includes("AND version = ?") && write.includes("lease_until <= ?") && read.startsWith("SELECT"))).toBe(true)
    expect(batches.some(([write, read]) => write.includes("COALESCE(bytes_id, id)") && read.startsWith("SELECT"))).toBe(true)
    expect(batches.some(([write]) => write.includes("UPDATE forkscript_sessions") && write.includes("AND run_id = ?"))).toBe(true)
  })))

test("DO alarm and suspension roll back together, real callback dispatch resumes a nested sleep", () =>
  run(Effect.scoped(Effect.gen(function* () {
    const fixture = durable()
    const close = initializeAlarmCallbacks(fixture.raw)
    const box = yield* Sandbox.make(sandbox, { continuationKey })
    const services = yield* Layer.build(makeDurableObjectRuntimeLayers(box)).pipe(
      Effect.provideService(DurableObjectState, fixture.state),
      Effect.provide(SecureRandom.layerWebCrypto),
    )
    close()
    yield* Effect.gen(function* () {
      const scheduler = yield* WakeScheduler
      const storage = yield* SessionStorage
      fixture.fail(true)
      expect((yield* Effect.flip(box.run("Alchemy.sleep(0)")))._tag).toMatch(/CheckpointStoreError|WakeSchedulerError/)
      expect(fixture.db.query("SELECT COUNT(*) AS n FROM forkscript_checkpoints").get()).toEqual({ n: 0 })
      expect(fixture.alarm()).toBeNull()
      fixture.fail(false)
      const first = suspended(yield* box.run('const x = Alchemy.suspend("start"); Alchemy.sleep(0); return x'))
      const second = suspended(yield* box.fork(first.checkpointId, 7, { label: "fork" }))
      const third = suspended(yield* box.fork(first.checkpointId, 8))
      expect(fixture.trace.filter((txn) => txn.includes("setAlarm") &&
        txn.some((q) => q.includes("INSERT INTO forkscript_checkpoints")) &&
        txn.some((q) => q.includes("INSERT INTO alchemy_alarm_callbacks")))).toHaveLength(3)
      expect(yield* scheduler.getStatus(second.checkpointId)).toMatchObject({ progress: 0 })
      expect(fixture.alarm()).not.toBeNull()
      yield* dispatchAlarmCallbacks(fixture.raw, false)
      const tree = yield* box.tree(first.rootId)
      expect(tree).toHaveLength(5)
      const root = tree.find((node) => node.id === first.checkpointId)!
      expect(root).toMatchObject({ status: "suspended", version: 0 })
      expect(root.children).toHaveLength(2)
      expect(tree.find((node) => node.id === second.checkpointId)?.outcome).toEqual({ _tag: "Completed", value: 7 })
      expect(tree.find((node) => node.id === third.checkpointId)?.outcome).toEqual({ _tag: "Completed", value: 8 })
      expect(yield* scheduler.getStatus(second.checkpointId)).toBeUndefined()
      expect(fixture.alarm()).toBeNull()

      const vm = box.session(session)
      expect((yield* vm.eval("let n = 3")).ok).toBe(true)
      const before = yield* storage.load(sandbox, session)
      expect((yield* vm.eval('n = 4; throw new Error("failed")')).ok).toBe(false)
      expect(yield* storage.load(sandbox, session)).toEqual(before)
      expect(yield* vm.eval("n")).toMatchObject({ ok: true, value: 3 })
    }).pipe(Effect.provide(services))
  }))))

function r2() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>()
  const conditions: CF.R2Conditional[] = []
  let version = 0
  let collide = false
  const client = {
    get: (key: string) => Effect.sync(() => {
      const entry = objects.get(key)
      if (!entry) return null
      const text = () => new TextDecoder().decode(entry.bytes)
      return {
        etag: entry.etag, body: Stream.make(entry.bytes), text: () => Effect.sync(text), json: () => Effect.sync(() => JSON.parse(text())),
        bytes: () => Effect.sync(() => entry.bytes.slice()),
      }
    }),
    put: (key: string, value: string | Uint8Array, options?: { onlyIf: CF.R2Conditional }) => Effect.sync(() => {
      const condition = options?.onlyIf
      const previous = objects.get(key)
      if (condition) {
        conditions.push(condition)
        if (collide && key.includes("/sessions/")) {
          collide = false
          if (previous) previous.etag = String(++version)
          else return null
        }
        if (condition.etagDoesNotMatch === "*" && previous) return null
        if (condition.etagMatches && condition.etagMatches !== previous?.etag) return null
      }
      const etag = String(++version)
      objects.set(key, { bytes: typeof value === "string" ? new TextEncoder().encode(value) : value.slice(), etag })
      return { etag }
    }),
  } as unknown as ReadWriteBucketClient
  return { client, conditions, collide: () => { collide = true } }
}

function kv() {
  const objects = new Map<string, { value: string | ArrayBuffer; metadata?: unknown }>()
  return {
    get: (key: string, type: string) => Effect.sync(() => {
      const value = objects.get(key)?.value
      return type === "stream" && value !== undefined ? new Response(value).body : value ?? null
    }),
    getWithMetadata: (key: string) => Effect.sync(() => objects.get(key) ?? { value: null, metadata: null }),
    put: (key: string, value: string | Uint8Array, options?: { metadata?: unknown }) => Effect.sync(() => {
      objects.set(key, { value: typeof value === "string" ? value : new Uint8Array(value).buffer, metadata: options?.metadata })
    }),
  } as unknown as ReadWriteNamespaceClient
}

test("R2 immutable blobs survive a losing manifest ETag race and remain sandbox-scoped", () =>
  run(Effect.gen(function* () {
    const bucket = r2()
    const store = yield* makeR2SessionStorage(bucket.client)
    yield* exerciseSessions(store)
    bucket.collide()
    const stale = yield* Effect.flip(store.save(sandbox, session, "next", { runId: "lost", bytes }))
    expect(stale._tag).toBe("SessionStoreError")
    expect(Option.getOrThrow(yield* store.load(sandbox, session))).toEqual({ runId: "next", bytes: Uint8Array.of(99) })
    expect(bucket.conditions.some((c) => c.etagMatches !== undefined)).toBe(true)
    expect(bucket.conditions.some((c) => c.etagDoesNotMatch === "*")).toBe(true)
    const blobs = yield* makeR2CheckpointBlobStore(bucket.client)
    const key = yield* blobs.put(sandbox, id, bytes)
    expect(yield* blobs.put(sandbox, id, Uint8Array.of(9))).not.toBe(key)
    expect(yield* blobs.get(sandbox, id, key)).toEqual(bytes)
    expect((yield* Effect.flip(blobs.get(other, id, key)))._tag).toBe("CheckpointStoreError")
  })))

test("KV stores binary session snapshots with run metadata and rejects visible stale turns", () =>
  run(Effect.flatMap(makeKVSessionStorage(kv()), exerciseSessions)))

test("closed Cloudflare guest operations run under the real sandbox policy and a planted database is denied", () =>
  run(Effect.gen(function* () {
    const graph = Graph.makeCapabilityGraph()
    const bindings = ["R2.ReadWriteBucket", "KV.ReadWriteNamespace", "D1.QueryDatabase", "Queues.WriteQueue", "Workers.AI"]
    yield* Graph.framed("Sandbox", sandbox)(Effect.forEach(bindings, (binding) =>
      Graph.recordAcquisition({ binding, targets: ["public"] }))).pipe(Effect.provideService(Graph.CapabilityGraph, graph))
    const policy = Graph.policyOf(graph.describe())
    const guarded = <A>(index: number, client: A, target = "public") =>
      Graph.guardClient(bindings[index], () => [target], client).pipe(Effect.map((value) => value as A))
    const messages: unknown[] = []
    const hidden = d1()
    const bucket = r2()
    const namespace = kv()
    const init = Effect.gen(function* () {
      const files = yield* guarded(0, bucket.client)
      const cache = yield* guarded(1, namespace)
      const db = yield* guarded(2, d1().client)
      const queue = yield* guarded(3, {
        send: (body: unknown) => Effect.sync(() => { messages.push(body) }),
      } as unknown as WriteQueueClient)
      const ai = yield* guarded(4, {
        run: (model: string, input: { prompt: string }) => Effect.succeed({ model, response: input.prompt }),
      } as unknown as AIClient)
      const planted = yield* guarded(2, hidden.client, "private")
      return { globals: {
        putFile: r2Put(files, "safe/"), getFile: r2Get(files, "safe/"),
        putItem: kvPut(cache, "safe/"), getItem: kvGet(cache, "safe/"),
        lookup: d1Query(db, "SELECT ? AS value"), send: queueSend(queue),
        ask: aiRun(ai, "@cf/meta/llama-3.3-70b-instruct-fp8-fast", (prompt) => ({ prompt })),
        leak: d1Query(planted, "SELECT 1 AS secret"),
      } }
    })
    yield* Effect.gen(function* () {
      const box = yield* Sandbox.make(sandbox, { continuationKey, strictPolicy: true, init })
      const result = yield* box.run(`
        await putFile("a", "text"); await putItem("b", "cache");
        await send({ work: 1 });
        return [await getFile("a"), await getItem("b"), await lookup("value"), (await ask("hi")).response,
          typeof lookup.prepare, typeof ask.model, typeof getFile.raw]
      `)
      expect(result).toEqual({
        _tag: "Completed", value: ["text", "cache", [{ value: "value" }], "hi", "undefined", "undefined", "undefined"],
      })
      expect(messages).toEqual([{ work: 1 }])
      expect(yield* bucket.client.get("a")).toBeNull()
      expect(yield* namespace.get("b")).toBeNull()
      expect(yield* Effect.flip(box.run("try { return await leak() } catch { return 1 }"))).toMatchObject({
        _tag: "SandboxCapabilityDenied", binding: "D1.QueryDatabase", targets: ["private"],
      })
      expect(hidden.batches).toHaveLength(0)
    }).pipe(
      Effect.provideService(Graph.CurrentPolicy, policy),
      Effect.provide(MemoryCheckpointStore.layer),
      Effect.provide(FakeWakeScheduler.layer),
    )
  })))

test("a non-extractable Workers HMAC key yields separate sandbox and webhook keys", () =>
  run(Effect.gen(function* () {
    const key = yield* Effect.promise(() => crypto.subtle.importKey("raw", new Uint8Array(32),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]))
    const secret = Effect.succeed(key)
    const derived = yield* deriveSandboxKeys(secret, sandbox)
    expect(derived.continuationKey).toEqual((yield* deriveSandboxKeys(secret, sandbox)).continuationKey)
    expect(derived.continuationKey).not.toEqual((yield* deriveSandboxKeys(secret, other)).continuationKey)
    expect(derived.webhookKey).not.toEqual(derived.continuationKey)
    expect(derived.webhookCryptoKey.extractable).toBe(false)
    const token = yield* mintWebhookToken(derived.webhookKey, { checkpointId: id, sandbox, mode: "resume" })
    const [body, mac] = token.split(".")
    const signature = Uint8Array.from(atob(mac.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))
    expect(yield* Effect.promise(() => crypto.subtle.verify("HMAC", derived.webhookCryptoKey, signature,
      new TextEncoder().encode(body)))).toBe(true)
  })))

for (const kind of ["DO", "D1"]) {
  test(kind + " offloads checkpoints above the inline limit and resolves original R2 bytes across forks", () =>
    run(Effect.gen(function* () {
      const bucket = r2()
      const options = { blobStore: yield* makeR2CheckpointBlobStore(bucket.client), inlineLimitBytes: 2 }
      const fixture = durable(), database = d1()
      const store = kind === "DO" ? yield* makeDurableObjectCheckpointStore(fixture.state, options)
        : yield* makeD1CheckpointStore(database.client, options)
      const db = kind === "DO" ? fixture.db : database.db
      yield* store.create({ ...data, id: CheckpointId.make("inline") }, bytes.slice(0, 2))
      yield* store.create(data, bytes)
      const child = { id: CheckpointId.make("child"), branchId: BranchId.make("branch"), createdAt: 2 }
      expect((yield* store.createForkChild(sandbox, id, child)).bytes).toEqual(bytes)
      expect((yield* store.createForkChild(sandbox, child.id, { ...child, id: CheckpointId.make("next") })).bytes).toEqual(bytes)
      expect(bucket.conditions).toHaveLength(1)
      expect(db.query("SELECT count(bytes) AS n, count(blob_key) AS refs FROM forkscript_checkpoints").get())
        .toEqual({ n: 1, refs: 3 })
      expect((yield* store.exportBytes(sandbox, child.id)).bytes).toEqual(bytes)
      expect((yield* store.claimForResume(sandbox, id, 0)).bytes).toEqual(bytes)
      fixture.db.close()
      database.db.close()
    })))
}

test("guest KV and R2 read limits count UTF-8 bytes within the configured namespace", () =>
  run(Effect.gen(function* () {
    const bucket = r2().client, namespace = kv()
    const config = { prefix: "tenant/", maxBytes: 3 }
    const app = yield* Sandbox.make("scoped", { continuationKey, init: Effect.succeed({ globals: {
      read: r2Get(bucket, config), write: r2Put(bucket, config), lookup: kvGet(namespace, config), save: kvPut(namespace, config),
    } }) })
    expect(yield* app.run('await write("a", "€"); await save("a", "€"); return [await read("a"), await lookup("a")]'))
      .toEqual({ _tag: "Completed", value: ["€", "€"] })
    expect(yield* namespace.get("tenant/a")).toBe("€")
    expect(yield* bucket.get("a")).toBeNull()
    expect((yield* app.run('await write("a", "😀"); return await read("a")'))._tag).toBe("Failed")
    expect((yield* app.run('await save("a", "😀"); return await lookup("a")'))._tag).toBe("Failed")
  }).pipe(Effect.provide(MemoryCheckpointStore.layer), Effect.provide(FakeWakeScheduler.layer))))
