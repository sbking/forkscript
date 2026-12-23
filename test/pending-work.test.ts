import { describe, expect, test } from "bun:test"
import { Host, Runtime } from "../src/index.js"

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
})
