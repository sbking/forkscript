import { describe, expect, test } from "bun:test"
import { ForkScript, Host, Runtime, SnapshotError, StreamingResponse, toBytes } from "../src/index.js"
import { getActiveWorld } from "../src/world.js"

const ask = `Fx.perform("ask")`

describe("live responses at a continuation boundary", () => {
  for (const [name, acquire, read] of [
    ["response", "await get()", "await held.text()"],
    ["reader", "(await get()).body.getReader()", "String.fromCharCode(...(await held.read()).value)"],
    ["iterator", "(await get()).body[Symbol.asyncIterator]()", "String.fromCharCode(...(await held.next()).value)"],
  ]) {
    test(`a host capture refuses a live ${name} before handing over durable work`, async () => {
      const events: Array<string> = []
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<number>()
      const runtime = Runtime.make({
        globals: () => ({
          get: Host.fn(async () => new StreamingResponse(new Response("hello"))),
          task: Host.durableFn<number>({
            start: () => { events.push("start"); return 41 },
            wait: (token) => {
              events.push("wait:" + token)
              started.resolve()
              return finish.promise
            },
            cancel: () => { events.push("cancel") },
          }),
          ready: Host.fn(() => started.promise, { type: "async", idempotent: true }),
          release: () => { events.push("release"); finish.resolve(42) },
        }),
        fx: () => ({ ask: Host.fx(() => { events.push("handler"); return "lost" }) }),
      })
      const result = await runtime.execute(`
        const held = ${acquire}
        const pending = task()
        await ready()
        try { ${ask}; return "unexpected" }
        catch (e) {
          const current = ${read}
          release()
          return [e.message, current, await pending]
        }`)
      expect(result).toMatchObject({ ok: true, value: [expect.stringContaining("response from get whose body is still live"), "hello", 42] })
      expect(events).toEqual(["start", "wait:41", "release"])
      expect(getActiveWorld()).toBe(0)
    })

    test(`a guest export refuses a live ${name} without consuming the shot`, async () => {
      const runtime = Runtime.make({ globals: () => ({ get: Host.fn(async () => new StreamingResponse(new Response("hello"))) }) })
      const result = await runtime.execute(`
        const source = ${acquire}
        const answer = Fx.handle(() => {
          const held = source
          const message = ${ask}
          return { held, message }
        }, { ask(_, k) {
          try { k.toBytes(); return "unexpected" }
          catch (e) { return k.resume(e.message) }
        } })
        const held = answer.held
        return [answer.message, ${read}]`)
      expect(result).toMatchObject({ ok: true, value: [expect.stringContaining("response from get whose body is still live"), "hello"] })
    })
  }

  for (const [name, before, after] of [
    ["dropped", "await get()", "200"],
    ["read", "const response = await get(); await response.text()", "response.status"],
    ["cancelled", "const response = await get(); await response.body.cancel()", "response.status"],
  ]) {
    test(`a ${name} response allows guest and host captures`, async () => {
      const rt = Runtime.make({
        globals: () => ({ get: Host.fn(async () => new StreamingResponse(new Response("hello"))) }),
        fx: () => ({ ask: Host.fx(async (_, k) => {
          const result = await k.resume(2)
          if (!result.ok) throw new Error(result.error.message)
          return result.value
        }) }),
      })
      expect(await rt.execute(`${before}; const n = ${ask}; return n + ${after}`)).toMatchObject({ ok: true, value: 202 })
      expect(await rt.execute(`
        ${before}
        return Fx.handle(() => ${ask} + ${after}, {
          ask(_, k) { return Continuation.fromBytes(k.toBytes()).resume(2) }
        })`)).toMatchObject({ ok: true, value: 202 })
    })
  }
})

test("guest v2 bytes keep repeated keys, strings and dense arrays inline through an actual import", async () => {
  const rt = ForkScript.make()
  const result = await rt.execute(`
    const k = "a_long_repeated_property_name"
    const v = "a sufficiently long value in several different object slots"
    const bytes = Fx.handle(() => {
      const rows = Array.from({ length: 128 }, (_, i) => ({ [k]: v, i, same: [v, v] }))
      const ix = ${ask}
      return [rows[ix].i, rows[ix][k], rows[0].same[1], rows.every(r => r[k] === r.same[0])]
    }, { ask(_, k) { return k.toBytes() } })
    return Continuation.fromBytes(bytes).resume(113)`)
  const v = "a sufficiently long value in several different object slots"
  expect(result).toMatchObject({ ok: true, value: [113, v, v, true] })
})

test("a host continuation restores its saved global object, parser mode and repeated strings", async () => {
  let bytes!: Uint8Array
  const key = "shared test runtime"
  const rt = ForkScript.make({
    globalObject: { name: "realm", undeclaredAssignment: "create" },
    continuationKey: key,
    fx: () => ({ ask: Host.fx((_, k) => { bytes = k.toBytes(); return "saved" }) }),
  })
  const fn = "function double(x: number) { return 2 * x }"
  const text = "a repeated host snapshot string that should be interned"
  const result = await rt.execute(`
    ${fn}
    const text = ${JSON.stringify(text)}
    const rows = [{ repeated: text }, { repeated: text }]
    score = 20
    const n = ${ask}
    return [double(score) + n, double.toString(), realm.score, rows[1].repeated, rows[0].repeated]`)
  expect(result).toMatchObject({ ok: true, value: "saved" })
  const other = Runtime.make({ continuationKey: key, globalObject: { name: "wrong" } })
  await expect(other.resumeContinuation(bytes, 2)).rejects.toThrow(SnapshotError)
  expect(await Runtime.make({ continuationKey: key }).resumeContinuation(bytes, 2)).toMatchObject({
    ok: true, value: [42, fn, 20, text, text],
  })
})

test("an idle session save explicitly records an unread response as lost", async () => {
  const rt = Runtime.make({ globals: () => ({ get: Host.fn(async () => new StreamingResponse(new Response("hello"))) }) })
  const session = rt.experimental.session()
  expect(await session.eval("const held = await get(); null")).toMatchObject({ ok: true })
  const saved = session.save()
  expect(saved.records.some((r) => r.t === "LostNative")).toBe(true)
  const restored = rt.experimental.restore(toBytes(saved))
  expect(await restored.eval("held.status")).toMatchObject({ ok: true, value: 200 })
  expect(await restored.eval("await held.text()")).toMatchObject({ ok: false })
})
