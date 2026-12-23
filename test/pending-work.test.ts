import { describe, expect, test } from "bun:test"
import { Host, Runtime, toBytes } from "../src/index.js"

describe("host work pending at a guest perform", () => {
  for (const isolate of [true, false]) {
    test(`one call with two shots waiting (isolate: ${isolate})`, async () => {
      const gate = Promise.withResolvers<{ nested: number[] }>()
      const calls: string[] = []
      const rt = Runtime.make({
        globals: () => ({
          read: Host.fn((_, call) => {
            calls.push(call.key)
            return gate.promise
          }, { type: "async" }),
          release: Host.fn(() => gate.resolve({ nested: [0] })),
        }),
      })
      const result = await rt.execute(`
        return await Fx.handle(async () => {
          const request = read()
          const value = Fx.perform('fork')
          const a = await request
          a.nested[0] += value
          const observed = a.nested[0]
          return [a === await request, observed]
        }, { fork(_, k) {
          const a = k.resume(1)
          const b = k.resume(2)
          release()
          return Promise.all([a, b])
        } }, { isolate: ${isolate} })`)
      expect(result).toMatchObject({ ok: true, value: [[true, 1], [true, isolate ? 2 : 3]] })
      expect(calls).toHaveLength(1)
    })
  }

  test("two performers share one host call across successive captures", async () => {
    const gate = Promise.withResolvers<number>()
    let calls = 0
    const rt = Runtime.make({
      globals: () => ({
        read: Host.fn(() => { calls++; return gate.promise }, { type: "async" }),
        release: Host.fn(() => gate.resolve(10)),
      }),
    })
    const result = await rt.execute(`
      return await Fx.handle(async () => {
        const first = async () => {
          const p = read()
          const n = Fx.perform('first')
          return n + await p
        }
        return await Promise.all([first(), (async () => Fx.perform('second'))()])
      }, {
        first(_, k) { return k.resume(1) },
        second(_, k) {
          const a = k.resume(2)
          const b = k.clone().resume(3)
          release()
          return Promise.all([a, b])
        }
      }, { isolate: false })`)
    expect(result).toMatchObject({ ok: true, value: [[11, 2], [11, 3]] })
    expect(calls).toBe(1)
  })

  test("a later run receives finished calls in the order they were made", async () => {
    const rt = Runtime.make({ globals: () => ({ read: Host.fn((id) => Promise.resolve(id), { type: "async" }) }) })
    const result = await rt.execute(`
      const settled = await Fx.handle(async () => {
        const log = []
        const wait = async id => { await read(id); log.push(id) }
        const start = read('x')
        const a = wait('a')
        await start
        const b = wait('b')
        await 0
        Fx.perform('pick')
        await Promise.all([a, b])
        return log
      }, { async pick(_, k) { return [await k.resume(), await k.resume(), await k.clone().resume()] } })
      return settled`)
    expect(result).toMatchObject({ ok: true, value: [["a", "b"], ["a", "b"], ["a", "b"]] })
  })

  test("a later resume, a clone and a portable copy see the original result", async () => {
    let calls = 0
    const rt = Runtime.make({
      globals: () => ({
        read: Host.fn(async () => { calls++; return { items: [{ n: 5 }] } }, { type: "async" }),
      }),
    })
    const result = await rt.execute(`
      return await Fx.handle(async () => {
        const request = read()
        await 0
        const n = Fx.perform('fork')
        const data = await request
        data.items[0].n += n
        return data.items[0].n
      }, { async fork(_, k) {
        let refused
        try { k.toBytes() } catch (e) { refused = e.message }
        const other = k.clone()
        const a = await k.resume(1)
        const restored = Continuation.fromBytes(k.toBytes())
        return [refused, a, await k.resume(2), await other.resume(3), await restored.resume(4), await restored.resume(5)]
      } })`)
    expect(result).toMatchObject({
      ok: true, value: [expect.stringContaining("host call still in flight"), 6, 7, 8, 9, 10],
    })
    expect(calls).toBe(1)
  })

  for (const type of ["sync", "async"] as const) for (const isolate of [true, false]) {
    test(`a promise inside a host argument belongs to each run (${type} host, isolate: ${isolate})`, async () => {
      const rt = Runtime.make({
        translate: { promises: "await" },
        globals: () => ({ echo: type === "sync" ? Host.fn(([v]) => v) : Host.fn(async ([v]) => v, { type }) }),
      })
      const result = await rt.execute(`
        return await Fx.handle(async () => {
          const early = (async () => echo([Promise.resolve().then(() => 0)]))()
          const nested = (async () => { await 0; await 0; return { x: [Promise.resolve(3)] } })()
          const v = Fx.perform('a')
          return [v, await early, await echo({ nested })]
        }, { a(_, k) { return Promise.all([k.resume(1), k.resume(2)]) } }, { isolate: ${isolate} })`)
      expect(result).toMatchObject({ ok: true, value: [1, 2].map((v) => [v, [0], { nested: { x: [3] } }]) })
    })
  }

  test("a rejection reaches each waiting helper without retrying the call", async () => {
    let calls = 0
    const rt = Runtime.make({
      globals: () => ({
        read: Host.fn(async () => { calls++; throw new Error("offline") }, { type: "async" }),
      }),
    })
    const result = await rt.execute(`
      return await Fx.handle(async () => {
        const p = read().catch(e => e.message.includes('offline'))
        const v = Fx.perform('fork')
        return [v, await p]
      }, { async fork(_, k) { return [await k.resume(1), await k.resume(2)] } })`)
    expect(result).toMatchObject({ ok: true, value: [[1, true], [2, true]] })
    expect(calls).toBe(1)
  })

  for (const abort of [false, true]) {
    test(`save and restore a durable call during ${abort ? "cleanup" : "two active shots"}`, async () => {
      const waiting = Promise.withResolvers<void>()
      const calls: string[] = []
      const make = (restored: boolean) => Runtime.make({
        globals: () => ({
          read: Host.durableFn<{ n: number }>({
            start: async () => { calls.push("start"); return { n: 10 } },
            cancel: () => { calls.push("cancel") },
            wait: async ({ n }, { signal }) => {
              calls.push("wait")
              if (restored) return { n }
              waiting.resolve()
              return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
            },
          }),
        }),
      })
      const program = make(false).program(`
        const log = []
        const value = await Fx.handle(async () => {
          const p = read()
          Fx.guard({ onAbort() { log.push('guard') } })
          try {
            const v = Fx.perform('fork')
            const data = await p
            data.n += v
            return data.n
          } finally { log.push((await p).n) }
        }, { async fork(_, k) {
          if (${abort}) { await k.abort(); return 0 }
          return await Promise.all([k.resume(1), k.resume(2)])
        } })
        return [value, log]`)
      const running = program.run()
      await waiting.promise
      const saved = await program.suspend()
      expect(await running).toBe(saved)
      if (!("state" in saved)) throw new Error("expected a suspended run")
      const resumed = await make(true).resume(toBytes(saved.state)).run()
      expect(resumed).toMatchObject({ ok: true, value: abort ? [0, [10, "guard"]] : [[11, 12], [11, 12]] })
      expect(calls).toEqual(["start", "wait", "wait"])
    })
  }
})

for (const inner of [true, false]) {
  test(`joined resumes of a nested handler each answer under a shared outer handler (inner isolate: ${inner})`, async () => {
    const result = await Runtime.make().execute(`
      const nested = body => Fx.handle(async () => await Fx.handle(body, {
        inner(v, k) { return Promise.all([k.resume(v), k.clone().resume(v + 1), k.resume(v + 2)]) }
      }, { isolate: ${inner} }), { outer(v, k) { return k.resume(v + 10) } }, { isolate: false })
      return [
        await nested(async () => { const x = Fx.perform('inner', 3); return Fx.perform('outer', x) }),
        await nested(async () => { await 0; const x = Fx.perform('inner', 3); const y = Fx.perform('outer', x); await 0; return y }),
        await nested(async () => { let x = 0; try { x = Fx.perform('inner', 3) } finally { x = Fx.perform('outer', x) } return x }),
      ]`)
    expect(result).toMatchObject({ ok: true, value: [[13, 14, 15], [13, 14, 15], [13, 14, 15]] })
  })
}

for (const trips of [1, 2]) {
  test(`a restored continuation keeps a nested one's shots apart (${trips} round trip${trips > 1 ? "s" : ""})`, async () => {
    const result = await Runtime.make().execute(`
      const through = k => { for (let i = 0; i < ${trips}; i++) k = Continuation.fromBytes(k.toBytes()); return k }
      const outer = { outer(v, k) { return through(k).resume(v + 10) } }
      const joined = await Fx.handle(async () => await Fx.handle(async () => {
        const seen = { n: Fx.perform('inner', 3) }
        seen.n += Fx.perform('outer', seen.n)
        return seen.n
      }, { inner(v, k) { return Promise.all([k.resume(v), k.clone().resume(v + 1), k.resume(v + 2)]) } }), outer, { isolate: false })
      const later = await Fx.handle(async () => {
        let held
        await Fx.handle(async () => { const x = Fx.perform('inner', 3); await 0; return x },
          { inner(v, k) { held = k; return k.resume(v) } })
        const y = Fx.perform('outer', 1)
        return [y, await held.resume(6), await held.resume(7)]
      }, outer, { isolate: false })
      return [joined, later]`)
    expect(result).toMatchObject({ ok: true, value: [[16, 18, 20], [11, 6, 7]] })
  })
}

for (const trips of [0, 1, 2]) {
  test(`an outer handler isolates what a restored continuation shares (${trips} round trips)`, async () => {
    const result = await Runtime.make().execute(`
      const through = k => { for (let i = 0; i < ${trips}; i++) k = Continuation.fromBytes(k.toBytes()); return k }
      const under = (outer, body) => Fx.handle(async () => await Fx.handle(body, {
        async inner(v, k) { Fx.perform('note'); return await through(k).resume(v) }
      }, { isolate: false }), { outer, async note(_, k) { return await k.resume() } })
      const counted = await under(async (v, k) => [await k.resume(1), await k.resume(2), await k.resume(3)], async () => {
        const seen = []
        const keep = () => seen
        Fx.perform('inner')
        seen.push(Fx.perform('outer'))
        return keep()
      })
      const settled = await under((_, k) => k.resume(), async () => {
        let open
        Fx.perform('inner')
        const gate = new Promise(resolve => { open = resolve })
        Fx.perform('inner')
        open(7)
        return await gate
      })
      return [counted, settled]`)
    expect(result).toMatchObject({ ok: true, value: [[[1], [2], [3]], 7] })
  })
}

for (const inner of [true, false]) for (const outer of [true, false]) {
  test(`paused work answers to the handler around the resume (isolate: ${inner}, ${outer})`, async () => {
    const result = await Runtime.make().execute(`
      const inner = clause => Fx.handle(async () => {
        const later = (async () => { for (let i = 0; i < 5; i++) await 0; return Fx.perform('outer', 1) })()
        const x = await Promise.resolve().then(() => Fx.perform('inner'))
        return [x, Fx.perform('outer', x), await later]
      }, { inner: clause }, { isolate: ${inner} })
      const log = []
      const under = (name, body) => Fx.handle(async () => await body(), {
        async outer(v, k) { log.push(name + v); return [name, await k.resume(v + 10)] }
      }, { isolate: ${outer} })
      const twice = await under('a', () => inner(async (_, k) => [await k.resume(1), await k.resume(2)]))
      const between = await under('a', () => inner((_, k) => under('b', () => k.resume(1))))
      let held
      await under('a', () => inner((_, k) => { held = Continuation.fromBytes(k.toBytes()) }))
      const escaped = await under('b', () => held.resume(1))
      return [twice, between, escaped, log.join(' ')]`)
    expect(result).toMatchObject({
      ok: true,
      value: [
        ["a", ["a", ["a", ["a", [[1, 11, 11], [2, 12, 11]]]]]],
        ["b", ["b", [1, 11, 11]]],
        ["b", ["b", [1, 11, 11]]],
        "a1 a1 a2 a1 b1 b1 b1 b1",
      ],
    })
  })
}

test("a shared resolver settles the current shot through every enclosing handler", async () => {
  const result = await Runtime.make().execute(`
    const run = (a, b, c) => Fx.handle(async () => await Fx.handle(async () => await Fx.handle(async () => {
      Fx.perform('a')
      let open
      const opened = new Promise(resolve => { open = resolve }).then(() => Fx.perform('b', 6))
      await (async () => Fx.perform('c'))()
      open(1)
      return await opened
    }, { async c(_, k) { return [await k.resume(), await k.resume()] } }, { isolate: c }),
      { async b(v, k) { return await k.resume(v) } }, { isolate: b }),
      { async a(_, k) { return await k.resume() } }, { isolate: a })
    const all = []
    for (const a of [true, false]) for (const b of [true, false]) for (const c of [true, false]) all.push(await run(a, b, c))
    return all`)
  expect(result).toMatchObject({ ok: true, value: Array.from({ length: 8 }, () => [6, 6]) })
})

for (const trips of [0, 1]) {
  test(`a shared resolver still reaches a second shot held by an isolating handler (${trips} round trips)`, async () => {
    const result = await Runtime.make().execute(`
      const through = k => { for (let i = 0; i < ${trips}; i++) k = Continuation.fromBytes(k.toBytes()); return k }
      return await Fx.handle(async () => {
        const early = (async () => { await 0; return Fx.perform('a', 1) })()
        return await Fx.handle(async () => await Fx.handle(async () => {
          await 0
          let open
          const opened = new Promise(resolve => { open = resolve }).then(() => Fx.perform('a', 7))
          Fx.perform('c')
          open(1)
          return await opened
        }, { async c(_, k) { Fx.perform('b'); return [await k.resume(), await k.resume()] } }),
          { async b(_, k) { return await through(k).resume() } })
      }, { async a(v, k) { return await through(k).resume(v) } }, { isolate: false })`)
    expect(result).toMatchObject({ ok: true, value: [7, 7] })
  })
}

test("an effect performed after a wait in an abort's cleanup can be answered", async () => {
  const result = await Runtime.make().execute(`
    const run = async stop => {
      const log = []
      const value = await Fx.handle(async () => {
        const inner = Fx.handle(async () => {
          try { Fx.perform('stop') }
          finally { await 0; Fx.perform('report'); log.push('continued') }
        }, { stop })
        if (stop.length === 3) await inner
        return 8
      }, { async report(_, k) { log.push('handled'); return [await k.resume(1)] } })
      return [value, log]
    }
    return [await run((_, k) => { k.abort() }), await run(async (_, k, unused) => { await k.abort() })]`)
  expect(result).toMatchObject({ ok: true, value: [[[8], ["handled", "continued"]], [[8], ["handled", "continued"]]] })
})

test("a live handler keeps pending cleanup while completed handlers release unreachable reactions", async () => {
  const rt = Runtime.make({ limits: { maxLiveObjects: 500 } })
  const result = await rt.execute(`
    const log = []
    function discard() {
      Fx.handle(() => { new Promise(() => {}).then(() => 0) }, {})
    }
    for (let i = 0; i < 200; i++) discard()
    Fx.handle(() => {
      new Promise(() => {}).finally(() => log.push('cleanup'))
      for (let i = 0; i < 1000; i++) ({ i })
      Fx.perform('stop')
    }, { stop(_, k) { k.abort() } })
    return log`)
  expect(result).toMatchObject({ ok: true, value: ["cleanup"] })
})

test("unreferenced resolving functions do not keep discarded promises alive in a handler", async () => {
  const rt = Runtime.make({ limits: { maxLiveObjects: 500 } })
  const result = await rt.execute(`
    return Fx.handle(() => {
      for (let i = 0; i < 1000; i++) Promise.withResolvers()
      return Fx.perform('pick')
    }, { pick(_, k) { return k.resume(1) } }, { isolate: false })`)
  expect(result).toMatchObject({ ok: true, value: 1 })
})
