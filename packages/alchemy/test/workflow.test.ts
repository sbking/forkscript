import { exerciseLease } from "./lease.js"
import { expect, test } from "bun:test"
import * as Graph from "alchemy/CapabilityGraph"
import { Callbacks, type CallbackScheduleOptions } from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Clock, Effect, Exit, Redacted, Schema as S, type Scope } from "effect"
import { Host, type Json } from "forkscript/effect"
import {
  BranchContext, BranchId, CheckpointId, RootId, CheckpointStore, CheckpointWithBytes, makeCallbackWakeScheduler, mintWebhookToken,
  Sandbox, SandboxCapabilityDenied, SessionId, SessionStorage, verifyWebhookToken, WakeScheduler, type RunOutcome,
} from "../src/index.js"
import { FakeWakeScheduler, MemoryCheckpointStore, MemorySessionStorage, replayCheckpointLocally, withCapabilityPolicy } from "../src/testing/index.js"

function run<A, E>(effect: Effect.Effect<A, E, CheckpointStore | WakeScheduler | SessionStorage>) {
  return Effect.runPromise(effect.pipe(
    Effect.provide(MemoryCheckpointStore.layer),
    Effect.provide(FakeWakeScheduler.layer),
    Effect.provide(MemorySessionStorage.layer),
  ))
}
function suspended(outcome: RunOutcome) {
  if (outcome._tag !== "Suspended") throw new Error(JSON.stringify(outcome))
  return outcome
}
const continuationKey = "test-only-continuation-key"
const make = Sandbox.make("agent", { continuationKey })

test("plans a named sandbox, references it and rejects a hidden binding even when caught by the guest", () =>
  run(Effect.gen(function* () {
    const graph = Graph.makeCapabilityGraph()
    const binding = { binding: "Bucket.read", targets: ["Allowed"] }
    const init = Effect.gen(function* () {
      yield* Graph.recordAcquisition(binding)
      return { globals: {} }
    })
    yield* Graph.framed("Process", "run")(Effect.gen(function* () {
      const sandbox = yield* Sandbox.make("agent", { continuationKey, init })
      yield* sandbox.refer
    })).pipe(Effect.provideService(Graph.CapabilityGraph, graph))
    expect(graph.describe().find((term) => term.id === "Process:run")?.references)
      .toEqual([{ relation: "uses", to: "Sandbox:agent" }])
    expect(graph.ofFrame("Sandbox", "agent")).toEqual([{ ...binding, via: [] }])
    const policy = Graph.policyOf(graph.describe())
    let reads = 0
    yield* Effect.gen(function* () {
      const guard = (target: string) => Graph.guardClient(binding.binding, () => [target], {
        read: () => Effect.sync(() => ++reads),
      }).pipe(Effect.map((client) => client as { read: () => Effect.Effect<number> }))
      const planted = yield* guard("Secret")
      const allowed = yield* guard("Allowed")
      const sandbox = yield* Sandbox.make("agent", {
        continuationKey, strictPolicy: true,
        init: Effect.succeed({ globals: { read: Host.fn(allowed.read), leak: Host.fn(planted.read) } }),
      })
      expect(yield* sandbox.run("return read()")).toEqual({ _tag: "Completed", value: 1 })
      const denied = yield* Effect.flip(sandbox.run("try { return leak() } catch { return 1 }"))
      expect(denied).toMatchObject({ _tag: "SandboxCapabilityDenied", binding: binding.binding, targets: ["Secret"] })
      expect(reads).toBe(1)
    }).pipe(withCapabilityPolicy(policy))
    const strict = yield* Sandbox.make("agent", { continuationKey, strictPolicy: true })
    expect((yield* Effect.flip(strict.run("return 1")))._tag).toBe("SandboxCapabilityDenied")
    expect((yield* Effect.flip(strict.run("return 1").pipe(withCapabilityPolicy({ terms: {}, bindings: [] }))))._tag)
      .toBe("SandboxCapabilityDenied")
  })))

test("resumes a loop without replay, persists nested suspensions and round-trips exported checkpoints", () =>
  run(Effect.gen(function* () {
    const visits: number[] = []
    const init = Effect.succeed({ globals: { visit: Host.fn(([i]) => visits.push(i)) } })
    const sandbox = yield* Sandbox.make("loop", { continuationKey: Effect.succeed(Redacted.make(continuationKey)), init })
    const first = suspended(yield* sandbox.run(`
      let total: number = input;
      for (let i = 0; i < 3; i++) { visit(i); if (i > 0) total += Alchemy.suspend("step", i) }
      return total`, { input: 5 }))
    expect(visits).toEqual([0, 1])
    const worker = yield* Sandbox.make("loop", { continuationKey, init })
    const second = suspended(yield* worker.resume(first.checkpointId, 10))
    expect(second).toMatchObject({ rootId: first.rootId, payload: 2 })
    expect(yield* worker.resume(second.checkpointId, 20)).toEqual({ _tag: "Completed", value: 35 })
    expect(visits).toEqual([0, 1, 2])
    const tree = yield* worker.tree(first.rootId)
    const root = tree.find((node) => node.id === first.checkpointId)!
    expect(root.location?.line).toBe(3)
    expect(root.children).toEqual([second.checkpointId])
    expect(root.outcome).toEqual(second)
    expect(tree.find((node) => node.id === second.checkpointId)).toMatchObject({
      parentId: first.checkpointId, branchId: root.branchId, input: 20, status: "completed",
    })
    const exported = yield* worker.exportCheckpoint(second.checkpointId)
    const decoded = S.decodeUnknownSync(CheckpointWithBytes)(S.encodeSync(CheckpointWithBytes)(exported))
    expect(yield* replayCheckpointLocally(worker, decoded, 30)).toEqual({ _tag: "Completed", value: 45 })
    exported.bytes.fill(0)
    expect((yield* worker.exportCheckpoint(second.checkpointId)).bytes).toEqual(decoded.bytes)
    expect((yield* Effect.flip(replayCheckpointLocally(worker, exported)))._tag).toBe("SandboxExecutionError")
    expect((yield* Effect.flip((yield* make).resume(first.checkpointId)))._tag).toBe("CheckpointNotFound")
  })))

test("three parallel forks have independent durable call keys and leave the original claimable exactly once", () =>
  run(Effect.gen(function* () {
    const start: string[] = [], wait: string[] = []
    const sandbox = yield* Sandbox.make("agent", { continuationKey, init: Effect.succeed({ globals: {
      job: Host.durableFn({
        start: (_, call) => Effect.gen(function* () {
          const branch = (yield* BranchContext)!
          start.push(branch.scopedKey(call.key))
          return branch.branchId
        }),
        wait: (data, call) => Effect.gen(function* () {
          const branch = (yield* BranchContext)!
          wait.push(branch.scopedKey(call.key))
          return data
        }),
        cancel: () => Effect.void,
      }),
    } }) })
    const parent = suspended(yield* sandbox.run('const answer = Alchemy.suspend("ask"); return [answer, await job()]'))
    const before = yield* sandbox.exportCheckpoint(parent.checkpointId)
    const results = yield* Effect.forEach([1, 2, 3], (value) =>
      sandbox.fork(parent.checkpointId, value, { label: String(value) }), { concurrency: "unbounded" })
    expect(new Set(start).size).toBe(3)
    expect(new Set(wait)).toEqual(new Set(start))
    const tree = yield* sandbox.tree(parent.rootId)
    expect(tree).toHaveLength(4)
    expect(new Set(tree.map((node) => node.branchId)).size).toBe(4)
    for (const child of tree.filter((node) => node.parentId)) {
      expect(child.parentId).toBe(parent.checkpointId)
      expect(results).toContainEqual({ _tag: "Completed", value: [child.input!, child.branchId] })
    }
    expect(yield* sandbox.exportCheckpoint(parent.checkpointId)).toEqual(before)
    const race = yield* Effect.all([Effect.exit(sandbox.resume(parent.checkpointId, 4)), Effect.exit(sandbox.resume(parent.checkpointId, 5))],
      { concurrency: "unbounded" })
    expect(race.filter(Exit.isSuccess)).toHaveLength(1)
    expect(start[3].startsWith(before.record.branchId + ":")).toBe(true)
    expect((yield* Effect.flip(sandbox.resume(parent.checkpointId)))._tag).toBe("CheckpointConflict")
    expect((yield* sandbox.fork(parent.checkpointId, 6))._tag).toBe("Completed")
  })))

test("throw is catchable and abort unwinds finally, skips catch and cancels the timer", () =>
  run(Effect.gen(function* () {
    const events: string[] = []
    const sandbox = yield* Sandbox.make("agent", { continuationKey, init: Effect.succeed({
      globals: { note: Host.fn(([event]) => events.push(event)) },
    }) })
    const code = 'try { Alchemy.sleep("5s") } catch (e) { note("catch"); return e.message } finally { note("finally") }'
    const first = suspended(yield* sandbox.run(code))
    expect(yield* sandbox.fail(first.checkpointId, new Error("no"))).toEqual({ _tag: "Completed", value: "no" })
    const second = suspended(yield* sandbox.run(code))
    const scheduler = yield* WakeScheduler
    expect(yield* scheduler.getStatus(second.checkpointId)).toMatchObject({ progress: 0, scheduledAt: 5000 })
    yield* sandbox.abort(second.checkpointId, "stop")
    expect(events).toEqual(["catch", "finally", "finally"])
    expect(yield* scheduler.getStatus(second.checkpointId)).toBeUndefined()
    expect((yield* sandbox.tree(second.rootId))[0].status).toBe("aborted")
  })))

test("virtual time supports every, at, cron and duplicate wake delivery", () =>
  run(Effect.gen(function* () {
    const sandbox = yield* make
    const fake = FakeWakeScheduler.make()
    yield* Effect.gen(function* () {
      const record = suspended(yield* sandbox.run('Alchemy.sleep("2 seconds"); return 42'))
      expect(yield* fake.advance(1999)).toEqual([])
      const [wake] = yield* fake.advance(1)
      expect((yield* Effect.flip(sandbox.wake({ ...wake, expectedVersion: 2 })))._tag).toBe("CheckpointConflict")
      expect(yield* sandbox.wake(wake)).toEqual({ _tag: "Completed", value: 42 })
      expect((yield* Effect.flip(sandbox.wake(wake)))._tag).toBe("CheckpointConflict")
      expect(wake.checkpointId).toBe(record.checkpointId)
      const timings: Json[] = [{ every: "3s" }, { at: 5000 }, { cron: "* * * * *", timeZone: "UTC" }]
      for (const timing of timings) {
        const next = suspended(yield* sandbox.run("Alchemy.schedule(input); return 1", { input: timing }))
        const job = yield* fake.trigger(next.checkpointId)
        yield* sandbox.wake(job)
        expect(yield* fake.getStatus(next.checkpointId)).toBeUndefined()
      }
    }).pipe(Effect.provideService(WakeScheduler, fake))
  })))

test("Alchemy callbacks dispatch versioned progress and acknowledge duplicate claims", () =>
  run(Effect.gen(function* () {
    const sandbox = yield* make
    let progress: number | undefined
    let revoked = false
    const packet: { run?: () => Promise<unknown> } = {}
    const scheduler = yield* makeCallbackWakeScheduler("wake", (wake) => revoked
      ? Effect.fail(new SandboxCapabilityDenied({ sandbox: sandbox.name, binding: "test", targets: [] }))
      : sandbox.wake(wake)).pipe(
      Effect.provideService(RuntimeContext, {
        Type: "Test", id: "local", env: {}, get: () => Effect.succeed(undefined), set: (key) => Effect.succeed(key),
      }),
      Effect.provideService(Callbacks, {
        make: <P, R>(name: string, handler: (payload: P) => Effect.Effect<unknown, never, R>) => Effect.gen(function* () {
          const context = yield* Effect.context<Exclude<R, Scope.Scope>>()
          expect(name).toBe("wake")
          return {
            schedule: (_: string, options: CallbackScheduleOptions<P>) => Effect.sync(() => {
              progress = options.progress
              packet.run = () => Effect.runPromiseWith(context)(Effect.scoped(handler(options.payload)))
            }),
            cancel: () => Effect.void,
            getStatus: () => Effect.succeed(undefined),
          }
        }),
      }),
    )
    const first = suspended(yield* sandbox.run("Alchemy.sleep(0); return 9").pipe(Effect.provideService(WakeScheduler, scheduler)))
    expect(progress).toBe(0)
    yield* Effect.promise(packet.run!)
    yield* Effect.promise(packet.run!)
    expect((yield* sandbox.tree(first.rootId))[0].outcome).toEqual({ _tag: "Completed", value: 9 })
    yield* scheduler.schedule(CheckpointId.make("deleted"), { after: 0 }, 0)
    yield* Effect.promise(packet.run!)
    revoked = true
    yield* Effect.promise(packet.run!)
    revoked = false
    const next = suspended(yield* sandbox.run("Alchemy.sleep(0); return 10").pipe(Effect.provideService(WakeScheduler, scheduler)))
    const store = yield* CheckpointStore
    yield* store.claimForResume(sandbox.name, next.checkpointId, 0)
    expect(yield* Effect.promise(() => packet.run!().catch((error) => error)))
      .toMatchObject({ _tag: "CheckpointConflict", actualStatus: "running" })
  })))

test("restoration preserves the tighter per-run live object limit across runtime changes", () =>
  run(Effect.gen(function* () {
    const first = suspended(yield* (yield* make).run(`
      Alchemy.suspend("start"); const xs = [];
      for (let i = 0; i < 1000; i++) xs.push({ i }); return xs.length`, { limits: { maxLiveObjects: 100 } }))
    const worker = yield* Sandbox.make("agent", { continuationKey, limits: { maxLiveObjects: 2000 } })
    expect(yield* worker.resume(first.checkpointId)).toMatchObject({ _tag: "Failed", error: { kind: "ObjectLimitExceeded" } })
  })))

test("WebCrypto binds mode, sandbox, expiry and checkpoint and rejects tampered tokens", () =>
  run(Effect.gen(function* () {
    const sandbox = yield* make
    const { checkpointId } = suspended(yield* sandbox.run('return Alchemy.suspend("ask")'))
    const claims = { checkpointId, sandbox: sandbox.name, mode: "fork" as const }
    const token = yield* mintWebhookToken("secret", claims)
    expect(yield* verifyWebhookToken("secret", token, sandbox.name)).toEqual(claims)
    for (const altered of ["x" + token.slice(1), token + "x", token.slice(0, -1), "invalid"]) {
      expect((yield* Effect.flip(verifyWebhookToken("secret", altered, sandbox.name))).reason).toBe("invalid")
    }
    const other = yield* Sandbox.make("other", { continuationKey })
    expect((yield* Effect.flip(verifyWebhookToken("secret", token, other.name))).reason).toBe("sandbox")
    const expired = yield* mintWebhookToken("secret", { ...claims, exp: yield* Clock.currentTimeMillis })
    expect((yield* Effect.flip(verifyWebhookToken("secret", expired, sandbox.name))).reason).toBe("expired")
  })))

test("sessions restore closures and cold blobs, roll back failed cells and use new run IDs", () =>
  run(Effect.gen(function* () {
    const keys: string[] = []
    const init = Effect.succeed({ globals: { track: Host.fn((_, call) => keys.push(call.key)) } })
    const id = SessionId.make("session")
    const open = Sandbox.make("agent", { continuationKey, init })
    const session = (yield* open).session(id)
    expect((yield* session.eval('track(); let n = 2; const read = () => n; const cold = { x: 10 }')).ok).toBe(true)
    const unloaded = yield* session.unload(["cold"])
    expect(unloaded.unloaded).toContain("cold")
    const saved = yield* session.save()
    const restored = (yield* open).session(id)
    expect((yield* restored.eval('track(); n = 99; throw new Error("rollback")')).ok).toBe(false)
    const latest = yield* (yield* SessionStorage).load((yield* open).name, id)
    expect(latest).toMatchObject({ value: { runId: saved.runId } })
    expect(yield* restored.eval("track(); return read() + cold.x")).toMatchObject({ ok: true, value: 12 })
    expect(new Set(keys).size).toBe(3)
    yield* restored.eval("n = 45")
    expect(yield* restored.eval("return read()")).toMatchObject({ ok: true, value: 45 })
    yield* restored.restore(saved)
    yield* restored.trim({ all: true })
    expect(yield* session.eval("return read()")).toMatchObject({ ok: true, value: 2 })
  })))

test("runtime policy from Alchemy's env guards resumed Host.fx calls and rejects stale authority", () =>
  run(Effect.gen(function* () {
    let policy = JSON.stringify({ terms: { "Sandbox:agent": [] }, bindings: [] })
    yield* Effect.gen(function* () {
      const sandbox = yield* Sandbox.make("agent", {
        continuationKey, strictPolicy: true,
        init: Effect.gen(function* () {
          const read = yield* Graph.guardClient("Secret.read", () => ["secret"], Effect.succeed("private"))
          if (!Effect.isEffect(read)) throw new Error("expected a guarded Effect")
          return { fx: { "Secret.get": Host.fx(() => read as Effect.Effect<string>) } }
        }),
      })
      const first = suspended(yield* sandbox.run('Alchemy.suspend("start"); return Fx.perform("Secret.get")'))
      expect(yield* Effect.flip(sandbox.fork(first.checkpointId))).toMatchObject({
        _tag: "SandboxCapabilityDenied", binding: "Secret.read",
      })
      policy = JSON.stringify({ terms: { "Sandbox:agent": [0] }, bindings: ["Secret.read|secret"] })
      expect(yield* Effect.flip(sandbox.resume(first.checkpointId))).toMatchObject({
        _tag: "SandboxCapabilityDenied", binding: Graph.POLICY_KEY,
      })
      expect((yield* sandbox.exportCheckpoint(first.checkpointId)).record.status).toBe("suspended")
    }).pipe(Effect.provideService(RuntimeContext, {
      Type: "Test", id: "env", env: {}, set: (key) => Effect.succeed(key),
      get: <T>(key: string) => Effect.succeed(key === Graph.POLICY_KEY ? policy as T : undefined),
    }))
  })))

test("guest values cannot forge suspension or change runtime ceilings", () =>
  run(Effect.gen(function* () {
    const sandbox = yield* Sandbox.make("agent", { continuationKey, limits: { maxLiveObjects: 100 } })
    expect(yield* sandbox.run('return { _tag: "Suspended", checkpointId: "invented" }'))
      .toMatchObject({ _tag: "Completed", value: { _tag: "Suspended" } })
    expect(yield* sandbox.run('Alchemy.schedule({ after: 1, every: 2 })')).toMatchObject({ _tag: "Failed" })
    expect(yield* sandbox.run("const xs = []; for (let i=0; i<1000; i++) xs.push({i}); return xs.length",
      { limits: { maxLiveObjects: 5000 } })).toMatchObject({ _tag: "Failed", error: { kind: "ObjectLimitExceeded" } })
  })))

test("aborting invalidates both direct forks and reusable webhook tokens", () =>
  run(Effect.gen(function* () {
    const webhook = { key: "test", baseUrl: "https://example.test", allowFork: true }
    const box = yield* Sandbox.make("agent", { continuationKey, webhook })
    const wait = suspended(yield* box.run('return Alchemy.waitForWebhook("event", { mode: "fork" })'))
    const token = wait.webhookUrl!.split("/").pop()!
    expect((yield* box.webhook(token, 1))._tag).toBe("Completed")
    yield* box.abort(wait.checkpointId)
    for (const action of [box.fork(wait.checkpointId), box.webhook(token, 2)]) {
      expect(yield* Effect.flip(action)).toMatchObject({ _tag: "CheckpointConflict", actualStatus: "aborted" })
    }
    expect(yield* box.tree(wait.rootId)).toHaveLength(2)
  })))

test("host webhook limits forbid forks by default and bound absolute, relative and omitted expiry", () =>
  run(Effect.gen(function* () {
    const webhook = { key: "test", baseUrl: "https://example.test", maxTtlMs: 60_000 }
    const box = yield* Sandbox.make("agent", { continuationKey, webhook })
    const run = 'return Alchemy.waitForWebhook("event", input)'
    const requests: Json[] = [{ mode: "fork" }, { expiresAt: Number.MAX_SAFE_INTEGER }, { ttlMs: 60_001 }]
    for (const input of requests) {
      expect((yield* Effect.flip(box.run(run, { input })))._tag).toBe("SandboxConfigurationError")
    }
    const disabled = yield* Sandbox.make("agent", { continuationKey, webhook: { ...webhook, allowFork: false } })
    expect((yield* Effect.flip(disabled.run(run, { input: { mode: "fork" } })))._tag).toBe("SandboxConfigurationError")
    const wait = suspended(yield* box.run(run, { input: {} }))
    const claims = yield* verifyWebhookToken(webhook.key, wait.webhookUrl!.split("/").pop()!, box.name)
    expect(claims.exp).toBeLessThanOrEqual((yield* Clock.currentTimeMillis) + webhook.maxTtlMs)
  })))

test("expired claims are fenced and an original wake can recover without running twice", () =>
  run(Effect.gen(function* () {
    const keys: string[] = []
    const box = yield* Sandbox.make("agent", { continuationKey, claimLeaseMs: 1234, init: Effect.succeed({
      globals: { record: Host.fn(() => Effect.gen(function* () {
        keys.push((yield* BranchContext)!.scopedKey("call"))
        return keys.length
      })) },
    }) })
    const { checkpointId } = suspended(yield* box.run("record(); Alchemy.sleep(0); return record()"))
    const store = yield* CheckpointStore
    yield* exerciseLease(store)
    const wake = { checkpointId, expectedVersion: 0 }
    const now = yield* Clock.currentTimeMillis
    const crashed = yield* store.claimForResume(box.name, checkpointId, 0, undefined, { now, leaseMs: 60_000 })
    expect(yield* Effect.flip(box.wake(wake))).toMatchObject({ _tag: "CheckpointConflict", actualStatus: "running" })
    expect(keys).toHaveLength(1)
    // Advance the clock supplied to the atomic store, without sleeping in the test.
    const later = now + 60_000
    const recovered = box.wake(wake).pipe(Effect.provideService(CheckpointStore, {
      ...store,
      claimForResume: (sandbox, id, version, value, options) =>
        store.claimForResume(sandbox, id, version, value, { now: later, leaseMs: options!.leaseMs }).pipe(
          Effect.tap(({ record }) => Effect.sync(() => { expect(record.leaseUntil).toBe(later + 1234) }))),
    }))
    const results = yield* Effect.all([Effect.exit(recovered), Effect.exit(recovered)], { concurrency: "unbounded" })
    expect(results.filter(Exit.isSuccess)).toHaveLength(1)
    expect(keys).toEqual([keys[0], keys[0]])
    expect(yield* Effect.flip(store.complete(box.name, checkpointId, crashed.record.version, { _tag: "Aborted" })))
      .toMatchObject({ actualVersion: 3, actualStatus: "completed" })
  })))

test("resume, fail and abort retain the original branch in guest finally blocks", () =>
  run(Effect.gen(function* () {
    const observed: string[] = []
    const box = yield* Sandbox.make("agent", { continuationKey, init: Effect.succeed({
      globals: { note: Host.fn(() => Effect.gen(function* () {
        observed.push((yield* BranchContext)!.branchId)
        return null
      })) },
    }) })
    for (const kind of ["resume", "fail", "abort"] as const) {
      const { checkpointId } = suspended(yield* box.run('try { Alchemy.suspend("go") } finally { note() }'))
      const { record } = yield* box.exportCheckpoint(checkpointId)
      yield* box[kind](checkpointId, "value")
      expect(observed.at(-1)).toBe(record.branchId)
    }
  })))

test("tree sorts nodes and child IDs by timestamp then ID", () =>
  run(Effect.gen(function* () {
    const box = yield* make
    const store = yield* CheckpointStore
    const rootId = RootId.make("root"), parentId = CheckpointId.make("root")
    const base = { sandbox: box.name, rootId, branchId: BranchId.make("b"), limits: {}, effect: "test" }
    for (const [id, createdAt] of [["root", 1], ["z", 3], ["c", 2], ["a", 2]] as const) {
      yield* store.create({ ...base, id: CheckpointId.make(id), createdAt, ...(id === "root" ? {} : { parentId }) }, new Uint8Array())
    }
    const tree = yield* box.tree(rootId)
    expect(tree.map((node) => String(node.id))).toEqual(["root", "a", "c", "z"])
    expect(tree[0].children.map(String)).toEqual(["a", "c", "z"])
  })))
