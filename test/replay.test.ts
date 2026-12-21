import { expect, it } from "bun:test"
import { Host, Runtime, toBytes } from "../src/index.js"

const samples = "return [Date.now(), new Date().getTime(), Date(), Math.random(), Math.random(), Math.random()]"

it("restarts the SplitMix64 stream per run, including reuse and concurrent runs", async () => {
  const rt = Runtime.make({ deterministic: { nowMs: 123456, seed: 42 } })
  const expected = [123456, 123456, "1970-01-01T00:02:03.456Z", 0.7415648787718233, 0.1599103928769201, 0.27860113025513866]
  const first = await rt.execute(samples)
  expect(first).toEqual({ ok: true, value: expected, metadata: null })
  expect(await Promise.all([rt.execute(samples), rt.execute(samples)])).toEqual([first, first])
  expect(await Runtime.make({ deterministic: true }).execute(samples)).toMatchObject({
    value: [0, 0, "1970-01-01T00:00:00.000Z", 0.8833108082136426, 0.43152799704850997, 0.026433771592597743],
  })
  const before = Date.now()
  const host = await Runtime.make({ deterministic: false }).execute("return Date.now()")
  if (!host.ok || typeof host.value !== "number") throw new Error(JSON.stringify(host))
  expect(host.value).toBeGreaterThanOrEqual(before)
  expect(host.value).toBeLessThanOrEqual(Date.now())
  for (const invalid of [{ seed: -1 }, { seed: NaN }, { seed: 1.5 }, { nowMs: Infinity }, { nowMs: 9e15 }]) {
    expect(() => Runtime.make({ deterministic: invalid })).toThrow(RangeError)
  }
})

it("continues at the next draw after saving to bytes and resuming in a fresh runtime", async () => {
  const ready = Promise.withResolvers<void>()
  const make = (pause: boolean, deterministic = true) => Runtime.make({
    deterministic: deterministic && { nowMs: 123456, seed: 42 },
    globals: () => ({
      wait: Host.fn(() => {
        ready.resolve()
        return pause ? new Promise(() => {}) : undefined
      }, { type: "async", idempotent: true }),
    }),
  })
  const program = make(true).program("const a = Math.random(); await wait(); return [a, Date.now(), Math.random()]")
  const running = program.run()
  await ready.promise
  const suspended = await program.suspend()
  expect(await running).toBe(suspended)
  if (!("state" in suspended)) throw new Error("expected a suspended run")
  await expect(make(false, false).resume(toBytes(suspended.state)).run()).rejects.toThrow(/deterministic mode/)
  expect(await make(false).resume(toBytes(suspended.state)).run()).toMatchObject({
    ok: true, value: [0.7415648787718233, 123456, 0.1599103928769201],
  })
})

it("limits live objects, leaving unreachable allocations and aliases out of the count", async () => {
  const make = (maxLiveObjects: number) => Runtime.make({ limits: { maxLiveObjects } })
  const code = "const keep = []; try { for (let i = 0; i < 1000; i++) keep.push({i}) } catch {} return keep.length"
  const rt = make(100)
  expect(await rt.execute(code)).toMatchObject({
    ok: false,
    error: { kind: "ObjectLimitExceeded", message: expect.stringContaining("maxLiveObjects") },
  })
  expect(await make(2000).execute(code)).toMatchObject({ ok: true, value: 1000 })
  expect(await rt.execute("const a = [], alias = {}; let x; for (let i=0;i<1000;i++) { x = {}; a.push(alias) } return a.length"))
    .toMatchObject({ ok: true, value: 1000 })
  for (const n of [0, -1, 1.5, NaN, Infinity, 2 ** 32]) expect(() => make(n)).toThrow(RangeError)
})

it("enforces the captured live object budget when resumeContinuation restores a host effect", async () => {
  const continuationKey = "live-object-test"
  let saved: Uint8Array | undefined
  const source = Runtime.make({
    continuationKey, limits: { maxLiveObjects: 100 },
    fx: () => ({ pause: Host.fx((_, k) => { saved = k.toBytes(); return null }) }),
  })
  await source.execute('Fx.perform("pause"); const keep = []; for (let i=0; i<1000; i++) keep.push({i}); return keep.length')
  if (!saved) throw new Error("Expected a captured host continuation")
  expect(await Runtime.make({ continuationKey }).resumeContinuation(saved, null)).toMatchObject({
    ok: false, error: { kind: "ObjectLimitExceeded", message: expect.stringContaining("100") },
  })
})

it("keeps the saved live object limit when a host delivers a large graph on resume", async () => {
  const ready = Promise.withResolvers<void>()
  const make = (pause: boolean) => Runtime.make({
    limits: { maxLiveObjects: pause ? 100 : 2000 },
    globals: () => ({
      receive: Host.fn(() => {
        ready.resolve()
        return pause ? new Promise(() => {}) : Array.from({ length: 200 }, (_, i) => ({ i }))
      }, { type: "async", idempotent: true }),
    }),
  })
  const program = make(true).program("const rows = await receive(); return rows.length")
  const running = program.run()
  await ready.promise
  const suspended = await program.suspend()
  await running
  if (!("state" in suspended)) throw new Error("expected a suspended run")
  expect(await make(false).resume(toBytes(suspended.state)).run()).toMatchObject({
    ok: false, error: { kind: "ObjectLimitExceeded", message: expect.stringContaining("100") },
  })
})

it("uses the same UTC date components on machines in different time zones", async () => {
  const code = `
    const d = new Date()
    const parts = [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getTimezoneOffset()]
    return [parts, d.toDateString(), d.toTimeString(), d.setHours(1),
      new Date(1970, 0, 1, 1).getTime(), Date.parse("1970-01-01T01:00:00")]
  `
  expect(await Runtime.make({ deterministic: true }).execute(code)).toMatchObject({
    ok: true,
    value: [[1970, 0, 1, 0, 0], "Thu Jan 01 1970", "00:00:00 GMT+0000 (Coordinated Universal Time)", 3600000, 3600000, 3600000],
  })
})
