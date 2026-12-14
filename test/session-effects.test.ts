import { describe, expect, test } from "bun:test"
import { ForkScript, Host, type Json, Runtime, toBytes } from "../src/index.js"
import { getActiveWorld } from "../src/world.js"

const memory = () => {
  const blobs = new Map<string, Uint8Array>()
  const reads: Array<string> = []
  const store: Runtime.SessionStore = {
    put: bytes => {
      const key = String(blobs.size + 1)
      blobs.set(key, bytes.slice())
      return key
    },
    get: async key => {
      reads.push(key)
      return blobs.get(key)!
    },
  }
  return { store, reads, blobs }
}

describe("effects in persistent sessions", () => {
  test("an already-settled reaction runs with the registering cell's key, bindings and handler", async () => {
    const calls: string[] = []
    const rt = Runtime.make({
      globals: run => ({ here: Host.fn((_, call) => {
        calls.push(run.id, call.key)
        return call.key
      }) }),
    })
    const session = rt.experimental.session({ runId: "base" })
    const answer = await session.eval(`
      return await Fx.handle(() => Promise.resolve(4).then(n => {
        const key = here()
        console.log(who)
        return Fx.perform("add", [key, n])
      }), { add([key, n], k) { return k.resume([key, n + 1]) } })`, {
      runId: "owner",
      bindings: { who: "owner" },
    })
    expect(calls).toEqual(["owner", "owner:0"])
    expect(answer).toMatchObject({ ok: true, value: ["owner:0", 5], logs: ["owner"] })
  })

  test("refuses Host.fx before reading arguments and preserves the sibling and the next cell", async () => {
    const started = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<number>()
    const events: string[] = []
    const rt = Runtime.make({
      globals: () => ({
        wait: Host.durableFn<string>({
          start: (_, call) => {
            events.push("start:" + call.key)
            return call.key
          },
          wait: key => {
            events.push("wait:" + key)
            started.resolve()
            return gate.promise
          },
          cancel: key => { events.push("cancel:" + key) },
        }),
        mark: () => { events.push("getter"); return 1 },
      }),
      fx: () => ({
        capture: Host.fx(() => { events.push("captured"); return 1 }),
        plus: (n: number) => n + 1,
      }),
    })
    const session = rt.experimental.session()
    const pending = session.eval("const kept = await wait(); return kept", { runId: "sibling" })
    await started.promise
    const refused = await session.eval('return Fx.perform("capture", { get n() { return mark() } })')
    expect(refused).toMatchObject({ ok: false, error: { message: expect.stringContaining("Host.fx 'capture' cannot capture a persistent session") } })
    expect(events).toEqual(["start:sibling:0", "wait:sibling:0"])
    gate.resolve(40)
    expect(await pending).toMatchObject({ ok: true, value: 40 })
    expect(await session.eval(`
      return Fx.handle(() => Fx.perform("capture", kept), {
        capture(n, k) { return k.resume(Fx.perform("plus", n) + 1) }
      })`)).toMatchObject({ ok: true, value: 42 })
    expect(events).toEqual(["start:sibling:0", "wait:sibling:0"])
  })

  for (const checkpoint of [false, true]) {
    test(`two nested handlers across reversed host deliveries and two shots (save ${checkpoint})`, async () => {
      const starts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      const gates = [Promise.withResolvers<number>(), Promise.withResolvers<number>()]
      let saving = checkpoint
      const calls: Array<string> = []
      const runtime = ForkScript.make({
        globals: run => ({
          park: Host.fn(([index], call) => {
            calls.push(call.key)
            const i = Number(index)
            starts[i]!.resolve()
            return saving ? new Promise(() => {}) : gates[i]!.promise
          }, { type: "async", idempotent: true }),
          key: Host.fn((_, call) => [run.id, call.key]),
        }),
      })
      let session = runtime.experimental.session({ runId: "base" })
      const code = `
        Promise.reject("warn-" + label)
        return await Fx.handle(async () => {
          return await Fx.handle(async () => {
            const data = new Uint16Array([1, 2])
            const base: number = await park(index)
            const delta = Fx.perform("pick")
            data[0] += delta
            const id = await Promise.resolve().then(() => key())
            console.log(label + ":" + data[0])
            return [label, data[0], base, id]
          }, { async pick(_, k) { return [await k.resume(1), await k.resume(3)] } })
        }, { unused(_, k) { return k.resume(0) } })`
      const start = (index: number, label: string) =>
        session.program(code, { runId: label, bindings: { label, index } }).run()
      let a = start(0, "alpha")
      let b = start(1, "beta")
      await Promise.all(starts.map(s => s.promise))
      expect(getActiveWorld()).toBe(0)
      if (checkpoint) {
        const saved = await session.suspend()
        expect(await a).toBe(saved)
        expect(await b).toBe(saved)
        saving = false
        const resumed = runtime.experimental.resume(toBytes(saved.state))
        session = resumed.session
        expect(resumed.programs.map(item => item.runId)).toEqual(["alpha", "beta"])
        b = resumed.programs[1]!.program.run()
        a = resumed.programs[0]!.program.run()
      }
      const expected = (label: string, base: number) => ({
        ok: true,
        value: [[label, 2, base, [label, label + ":1"]], [label, 4, base, [label, label + ":2"]]],
        logs: [label + ":2", label + ":4"],
        warnings: [{ message: expect.stringContaining("Uncaught warn-" + label) }],
      })
      gates[1]!.resolve(31)
      expect(await b).toMatchObject(expected("beta", 31))
      gates[0]!.resolve(11)
      expect(await a).toMatchObject(expected("alpha", 11))
      expect(calls).toEqual(checkpoint ? ["alpha:0", "beta:0", "beta:0", "alpha:0"] : ["alpha:0", "beta:0"])
      expect(getActiveWorld()).toBe(0)
      expect(await session.eval("return [typeof label, typeof index, key()]", { runId: "next" })).toMatchObject({
        ok: true, value: ["undefined", "undefined", ["next", "next:0"]],
      })
    })
  }

  test("restore refuses inconsistent cell owners before replaying host work", async () => {
    const entered = Promise.withResolvers<void>()
    const calls: string[] = []
    const rt = Runtime.make({
      globals: () => ({
        key: Host.fn((_, call) => call.key),
        hold: Host.fn((_, call) => {
          calls.push(call.key)
          entered.resolve()
          return calls.length === 1 ? new Promise(() => {}) : 42
        }, { type: "async", idempotent: true }),
      }),
    })
    const s = rt.experimental.session()
    const run = s.program('Promise.reject("warning"); return [await hold(), key()]', { runId: "owner:sub" }).run()
    await entered.promise
    const saved = await s.suspend()
    expect(await run).toBe(saved)
    // The maps are encoded as alternating keys and values. Identify each by its actual contents,
    // so the checks do not depend on record numbers or the ordering of VM fields.
    const refuse = (matches: (key: Json, value: Json) => boolean, value: Json, message: RegExp) => {
      let changes = 0
      const records = saved.state.records.map(record => {
        if (record.t !== "Map" || !Array.isArray(record.e) || !matches(record.e[0], record.e[1])) return record
        changes++
        return { ...record, e: [record.e[0], value, ...record.e.slice(2)] }
      })
      expect(changes).toBe(1)
      expect(() => rt.experimental.resume({ ...saved.state, records })).toThrow(message)
    }
    refuse(key => key === "nextTag", 1, /cell tag/)
    refuse((key, value) => key === 1 && value === "owner:sub", "other", /runId/)
    refuse((key, value) => key === 1 && value === 1, -1, /call counter/)
    // Even a nonnegative counter must lie beyond the key reserved for the pending call.
    refuse((key, value) => key === 1 && value === 1, 0, /call counter/)
    const records = saved.state.records.map(record => {
      if (record.t !== "HostCall" || !Array.isArray(record.f)) return record
      return { ...record, f: record.f.map(field => field === "owner:sub:0" ? "other:0" : field) }
    })
    expect(() => rt.experimental.resume({ ...saved.state, records })).toThrow(/call key/)
    refuse((key, value) => Array.isArray(key) && value === 1, 999, /rejection owner/)
    expect(calls).toEqual(["owner:sub:0"])
    const resumed = rt.experimental.resume(toBytes(saved.state))
    expect(await resumed.program.run()).toMatchObject({
      ok: true, value: [42, "owner:sub:1"], warnings: [{ message: expect.stringContaining("Uncaught warning") }],
    })
    expect(calls).toEqual(["owner:sub:0", "owner:sub:0"])
  })

  test("portable jobs join the receiving cell and never export a donor cell's tag", async () => {
    const rt = Runtime.make({
      continuationKey: "job-owner",
      globals: () => ({ key: Host.fn((_, call) => call.key) }),
    })
    const capture = `
      return Fx.handle(() => Fx.runDelimited(() => {
        const answer = Promise.resolve(2).then(n => [n, key()])
        Fx.perform("pause")
        return answer
      }), {
        pause(_, k) {
          try { return Array.from(k.toBytes()) }
          catch (e) { return [e.message, k.resume()] }
        },
      })`
    const session = rt.experimental.session()
    expect(await session.eval(capture, { runId: "owner" })).toMatchObject({
      ok: true,
      value: [expect.stringContaining("pending work bound to a session cell"), [2, "owner:0"]],
    })
    const exported = await rt.execute(capture)
    if (!exported.ok) throw new Error(exported.error.message)
    const result = await session.eval("return [Continuation.fromBytes(new Uint8Array(bytes)).resume(), key()]", {
      runId: "receiver", bindings: { bytes: exported.value },
    })
    expect(result).toMatchObject({ ok: true, value: [[2, "receiver:0"], "receiver:1"] })
  })

  test("a sibling cannot wake a finished cell while its host work is stopping", async () => {
    const gate = Promise.withResolvers<void>()
    const rt = Runtime.make({
      globals: () => ({
        go: Host.fn(() => gate.promise, { type: "async" }),
        key: Host.fn((_, call) => call.key),
      }),
    })
    const session = rt.experimental.session()
    expect(await session.eval("let wake; const log = []; const p = new Promise(r => { wake = r }); null"))
      .toMatchObject({ ok: true })
    const first = session.eval(`
      await go()
      p.then(() => log.push(key()))
      Promise.reject("first")
      return key()`, { runId: "first" })
    const second = session.eval(`
      await go()
      wake()
      await null
      Promise.reject("second")
      return [key(), log]`, { runId: "second" })
    gate.resolve()
    expect(await first).toMatchObject({
      ok: true, value: "first:1", warnings: [{ message: expect.stringContaining("Uncaught first") }],
    })
    expect(await second).toMatchObject({
      ok: true, value: ["second:1", []], warnings: [{ message: expect.stringContaining("Uncaught second") }],
    })
    const probe = await rt.experimental.restore(toBytes(session.save())).eval("return [key(), log]", { runId: "probe" })
    expect(probe).toMatchObject({ ok: true, value: ["probe:0", []] })
    expect(probe.ok && probe.warnings).toBeUndefined()
  })

  test("an idle restore never lends a retired reaction the next cell's host keys", async () => {
    const rt = Runtime.make({ globals: () => ({ key: Host.fn((_, call) => call.key) }) })
    const original = rt.experimental.session()
    expect(await original.eval(`
      const seen = []
      let wake
      const p = new Promise(r => { wake = r })
      p.then(() => seen.push(key()))
      null`, { runId: "retired" })).toMatchObject({ ok: true })
    const restored = rt.experimental.restore(toBytes(original.save()))
    for (const session of [original, restored]) {
      const result = await session.eval(`
        const current = p.then(() => seen.push(key()))
        wake()
        await current
        return [seen, key()]`, { runId: "next" })
      expect(result).toMatchObject({ ok: true, value: [["next:0"], "next:1"] })
    }
  })

  test("cancelling a cell drops its waiting reaction without cancelling another cell's reaction", async () => {
    const started = Promise.withResolvers<void>()
    const block = Promise.withResolvers<void>()
    const rt = Runtime.make({ globals: () => ({
      wait: Host.fn(() => { started.resolve(); return block.promise }, { type: "async" }),
    }) })
    const s = rt.experimental.session()
    expect(await s.eval("let wake; const events = []; const p = new Promise(r => { wake = r }); null")).toMatchObject({ ok: true })
    const abort = new AbortController()
    const a = s.eval(`
      Fx.handle(() => p.then(() => events.push("stale")), {})
      await wait()`, { signal: abort.signal, runId: "cancel" })
    await started.promise
    const b = s.eval('const live = p.then(() => events.push("live")); await wait(); wake(1); return await live', { runId: "live" })
    abort.abort()
    await expect(a).rejects.toMatchObject({ name: "AbortError" })
    block.resolve()
    expect(await b).toMatchObject({ ok: true, value: 1 })
    expect(await s.eval("events")).toMatchObject({ ok: true, value: ["live"] })
  })

  test("a delayed store fault inside a handler retries once and retains mixed source modes", async () => {
    const { store, reads } = memory()
    const calls: string[] = []
    const rt = Runtime.make({
      globalObject: { name: "realm", undeclaredAssignment: "create" },
      globals: () => ({ note: Host.fn((_, call) => { calls.push(call.key); return 2 }) }),
    })
    const original = rt.experimental.session({ store })
    const source = "function step(n: number) { return n + cold.n }"
    expect(await original.eval("const cold = { n: 10 }; realm.total = 5; null")).toMatchObject({ ok: true })
    expect(await original.eval(source, { typescript: true })).toMatchObject({ ok: true })
    expect(await original.eval("function js() { return step(2) }")).toMatchObject({ ok: true })
    const eager = rt.experimental.restore(toBytes(original.save()))
    const unloaded = await original.unload(["cold", "realm"])
    expect([...unloaded.unloaded].sort()).toEqual(["cold", "realm"])
    const restored = rt.experimental.restore(toBytes(original.save()), { store })
    expect(await restored.eval("typeof missing")).toMatchObject({ ok: true, value: "undefined" })
    expect(reads).toEqual([])
    const evaluate = (session: Runtime.Session) => session.eval(`
      return Fx.handle(() => {
        const x = note() + step(1)
        total += Fx.perform("read", x)
        return [total, js(), step.toString()]
      }, { read(n, k) { return k.resume(n) } })`, { runId: "fault" })
    const reference = await evaluate(eager)
    expect(reference).toMatchObject({ ok: true, value: [18, 12, source] })
    expect(await evaluate(restored)).toEqual(reference)
    expect(reads.length).toBe(2)
    expect(calls).toEqual(["fault:0", "fault:0"])
    expect(await restored.eval("try { Fx = 1 } catch {} try { Continuation = 1 } catch {}; return [typeof Fx.handle, typeof Continuation.fromBytes, Object.keys(realm)]")).toMatchObject({
      ok: true, value: ["function", "function", ["total"]],
    })
    const next = rt.experimental.restore(toBytes(restored.save()), { store })
    expect(await next.eval("[realm.total, js(), step.toString()]")).toMatchObject({ ok: true, value: [18, 12, source] })
  })
})

test("an imported closure keeps its code unit through unload, replacement and verified fault-in", async () => {
  const { store, reads, blobs } = memory()
  const rt = ForkScript.make({ continuationKey: "units" })
  const out = await rt.execute(`
    return Fx.handle(() => {
      const base = Fx.perform("close")
      return (x: number) => base + x
    }, { close(_, k) { return Array.from(k.toBytes()) } })`)
  if (!out.ok) throw new Error(out.error.message)
  const session = rt.experimental.session({ store })
  expect(await session.eval("const later = Continuation.fromBytes(new Uint8Array(bytes)).resume(40); later(2)", {
    bindings: { bytes: out.value },
  })).toMatchObject({ ok: true, value: 42 })
  const resident = session.save()
  expect(Object.keys(resident.units).length).toBe(1)
  expect(await rt.experimental.restore(toBytes(resident)).eval("later(3)")).toMatchObject({ ok: true, value: 43 })
  const unloaded = await session.unload(["later"])
  expect(unloaded.unloaded).toEqual(["later"])
  const idle = session.save()
  expect(Object.keys(idle.units)).toEqual([])
  const restored = rt.experimental.restore(toBytes(idle), { store })
  const id = unloaded.keys[0]!
  const original = blobs.get(id)!
  const malformed = JSON.parse(new TextDecoder().decode(original))
  const hash = Object.keys(malformed.units)[0]!
  malformed.units[hash][0].name = "wrong"
  blobs.set(id, new TextEncoder().encode(JSON.stringify(malformed)))
  await expect(restored.eval("later(4)")).rejects.toThrow(/imported unit is invalid/)
  expect(restored.bindings().find(b => b.name === "later")?.loaded).toBe(false)
  expect(Object.keys(restored.save().units)).toEqual([])
  blobs.set(id, original)
  expect(await restored.eval("later(5)")).toMatchObject({ ok: true, value: 45 })
  expect(reads).toEqual([id, id])
  expect(Object.keys(restored.save().units)).toEqual([hash])
})

test("re-entering a runtime from a synchronous host call does not inherit the handler's allocation world", async () => {
  const stamps: number[] = []
  // The round-trip driver reinstalls the nested runtime's globals on each restore.
  const globalWorlds = new Set<number>()
  const inner = Runtime.make({
    globals: () => {
      globalWorlds.add(getActiveWorld())
      return { data: { n: 0 } }
    },
  })
  const outer = Runtime.make({
    globals: () => ({
      launch: Host.fn(async () => {
        stamps.push(getActiveWorld())
        const nested = await inner.execute(`
          return Fx.handle(() => {
            Fx.perform("pick")
            return ++data.n
          }, { pick(_, k) { return [k.resume(), k.resume()] } })`)
        stamps.push(getActiveWorld())
        if (!nested.ok) throw new Error(nested.error.message)
        return nested.value
      }),
    }),
  })
  const answer = await outer.execute("return await Fx.handle(async () => await launch(), {})")
  expect(answer).toMatchObject({ ok: true, value: [1, 2] })
  expect(stamps).toEqual([0, 0])
  expect(globalWorlds).toEqual(new Set([0]))
  expect(getActiveWorld()).toBe(0)
})

test("a failed store read unwinds nested handlers without leaving their world active", async () => {
  const { store } = memory()
  let fail = true
  const session = Runtime.make().experimental.session({ store: {
    put: store.put,
    get: async key => {
      if (fail) throw new Error("read failed")
      return store.get(key)
    },
  } })
  expect(await session.eval("const cold = 42; null")).toMatchObject({ ok: true })
  expect((await session.unload(["cold"])).unloaded).toEqual(["cold"])
  const read = `return Fx.handle(() => {
    try { return Fx.handle(() => cold, {}) }
    catch (e) { return e.message }
  }, {})`
  expect(await session.eval(read)).toMatchObject({ ok: true, value: "read failed" })
  expect(getActiveWorld()).toBe(0)
  fail = false
  expect(await session.eval(read)).toMatchObject({ ok: true, value: 42 })
  expect(getActiveWorld()).toBe(0)
})

test("namespace and idempotency callbacks run outside the guest allocation world", async () => {
  const worlds: number[] = []
  const rt = Runtime.make({
    globals: () => ({
      commands: Host.namespace({
        keys: () => { worlds.push(getActiveWorld()); return ["read"] },
        resolve: () => { worlds.push(getActiveWorld()); return Host.fn(() => 3) },
      }),
      poll: Host.fn(() => 7, {
        type: "async",
        idempotent: () => { worlds.push(getActiveWorld()); return true },
      }),
    }),
  })
  expect(await rt.execute(`
    return await Fx.handle(async () => [Object.keys(commands), commands.read(), await poll()], {})
  `)).toMatchObject({ ok: true, value: [["read"], 3, 7] })
  expect(worlds).toEqual([0, 0, 0])
})

for (const type of ["sync", "async"] as const) {
  test(`${type} host results and thrown data belong to the receiving handler's world`, async () => {
    const rt = Runtime.make({
      globals: () => ({
        load: Host.fn(() => ({ n: 10 }), { type }),
        fail: Host.fn(() => { throw { n: 20 } }, { type }),
      }),
    })
    const result = await rt.execute(`
      return await Fx.handle(async () => {
        const loaded = await load()
        let caught
        try { await fail() } catch (e) { caught = e }
        Fx.perform("pick")
        return [++loaded.n, ++caught.n]
      }, { async pick(_, k) { return [await k.resume(), await k.resume()] } })`)
    expect(result).toMatchObject({ ok: true, value: [[11, 21], [11, 21]] })
  })
}
