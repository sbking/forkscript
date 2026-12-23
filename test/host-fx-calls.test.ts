import { describe, expect, it } from "bun:test"
import { ForkScript, Host, Runtime, toBytes } from "../src/index.js"

// A `Host.fx` handler's call is a host call like any other: each call has a key of its own (`Call.key`) that survives
// exporting and restoring its continuation, and the value a handler answers the run with is copied out of the program
// as a returned value is.

const deep = (levels: number): unknown => {
  let value: unknown = 1
  for (let i = 0; i < levels; i++) value = { a: value }
  return value
}

describe("Host.fx call keys", () => {
  it("are distinct for each call of the same op in one run", async () => {
    const keys: Array<string> = []
    const runtime = ForkScript.make({
      fx: () => ({
        "Gate.ask": Host.fx(async (arg: number, k, call) => {
          keys.push(call.key)
          const out = await k.resume(arg + 1)
          return out.ok ? out.value : out.error.message
        }),
      }),
    })
    const out = await runtime
      .program(`const a = Fx.perform("Gate.ask", 1); const b = Fx.perform("Gate.ask", a); return Fx.perform("Gate.ask", b)`, {
        runId: "r",
      })
      .run()
    expect(out).toMatchObject({ ok: true, value: 4 })
    expect(keys).toEqual(["r:0", "r:1", "r:2"])
  })

  it("count on across an exported continuation", async () => {
    const keys: Array<string> = []
    const runtime = ForkScript.make({
      fx: () => ({
        "Gate.ask": Host.fx(async (arg: number, k, call) => {
          keys.push(call.key)
          if (arg === 1) return { exported: Array.from(k.toBytes()) }
          const out = await k.resume(arg * 10)
          return out.ok ? out.value : out.error.message
        }),
      }),
    })
    const first = await runtime
      .program(`const a = Fx.perform("Gate.ask", 1); const b = Fx.perform("Gate.ask", a); return Fx.perform("Gate.ask", b)`, {
        runId: "r",
      })
      .run()
    if (!first.ok) throw new Error(first.error.message)
    if (!("value" in first)) throw new Error("the run was suspended")
    const bytes = new Uint8Array((first.value as { exported: Array<number> }).exported)
    expect(await runtime.resumeContinuation(bytes, 2)).toMatchObject({ ok: true, value: 200 })
    expect(keys).toEqual(["r:0", "r:1", "r:2"])
  })

  it("stay the same for the same call when a saved run is resumed again", async () => {
    const keys: Array<string> = []
    const make = (hang: boolean) =>
      Runtime.make({
        globals: () => ({
          wait: Host.fn(() => (hang ? new Promise(() => {}) : null), { type: "async", idempotent: true }),
        }),
        fx: () => ({
          "Gate.ask": Host.fx((arg: number, _k, call) => {
            keys.push(call.key)
            return arg
          }),
        }),
      })
    const program = make(true).program(`await wait(); return Fx.perform("Gate.ask", 7)`, { runId: "r" })
    const running = program.run()
    await Bun.sleep(5)
    const suspended = await program.suspend()
    await running
    if (!("state" in suspended)) throw new Error("expected a suspended run")
    const state = toBytes(suspended.state)
    expect(await make(false).resume(state).run()).toMatchObject({ ok: true, value: 7 })
    expect(await make(false).resume(state).run()).toMatchObject({ ok: true, value: 7 })
    expect(keys).toEqual(["r:1", "r:1"])
  })
})

describe("a Host.fx handler's answer to the run", () => {
  const runtime = (maxValueDepth?: number) =>
    ForkScript.make({
      ...(maxValueDepth === undefined ? {} : { limits: { maxValueDepth } }),
      fx: () => ({
        "Deep.sync": Host.fx((levels: number) => deep(levels)),
        "Deep.async": Host.fx(async (levels: number) => deep(levels)),
      }),
    })

  for (const op of ["Deep.sync", "Deep.async"]) {
    it(`is held to limits.maxValueDepth (${op})`, async () => {
      for (const [rt, limit] of [[runtime(), 256], [runtime(32), 32]] as const) {
        expect(await rt.execute(`return Fx.perform("${op}", ${limit})`)).toMatchObject({ ok: true, value: deep(limit) })
        const over = await rt.execute(`return Fx.perform("${op}", ${limit + 1})`)
        expect(over.ok).toBe(false)
        if (!over.ok) expect(over.error.message).toContain(`exceeds the maximum value depth of ${limit}.`)
      }
      expect(await runtime(4).execute(`return Fx.perform("${op}", 4)`)).toMatchObject({ ok: true, value: deep(4) })
      const overSet = await runtime(4).execute(`return Fx.perform("${op}", 5)`)
      expect(overSet.ok).toBe(false)
      if (!overSet.ok) expect(overSet.error.message).toContain("exceeds the maximum value depth of 4.")
    })
  }

  for (const handler of [false, true]) {
    const run = (answer: () => unknown) =>
      ForkScript.make({ fx: () => ({ ask: handler ? Host.fx(answer) : Host.fn(answer) }) }).execute(
        'return Fx.perform("ask", null)',
      )

    it(`checks the promise brand before dispatching a ${handler ? "Host.fx" : "Host.fn"} answer`, async () => {
      let reads = 0
      const forged = Object.create(Promise.prototype, { then: { get() { reads++; throw new Error("forged") } } })
      expect((await run(() => forged)).ok).toBe(false)
      const real = Object.defineProperty(Promise.resolve(42), "then", { get() { reads++; throw new Error("own then") } })
      expect(await run(() => real)).toMatchObject({ ok: true, value: 42 })
      expect(reads).toBe(0)
    })

    it(`copies a branded view in a ${handler ? "Host.fx" : "Host.fn"} answer without reading its iterator`, async () => {
      const view = new Uint8Array([7, 8])
      Object.defineProperty(view, Symbol.iterator, { get() { throw new Error("own iterator") } })
      const ask = handler
        ? Host.fx(async (_, k) => {
            const shot = await k.resume(view)
            return shot.ok ? shot.value : shot.error.message
          })
        : Host.fn(() => view)
      const result = await ForkScript.make({ fx: () => ({ ask }) }).execute('return Array.from(Fx.perform("ask", null))')
      expect(result).toMatchObject({ ok: true, value: [7, 8] })
    })
  }

  it("is the run's own copy, never the host's object", async () => {
    const held = { items: [1, 2], when: "now" }
    const runtime = ForkScript.make({
      fx: () => ({
        "Hold.sync": Host.fx(() => held),
        "Hold.async": Host.fx(async () => held),
      }),
    })
    for (const op of ["Hold.sync", "Hold.async"]) {
      const out = await runtime.execute(`return Fx.perform("${op}")`)
      if (!out.ok) throw new Error(out.error.message)
      expect(out.value).toEqual({ items: [1, 2], when: "now" })
      expect(out.value).not.toBe(held)
      expect((out.value as typeof held).items).not.toBe(held.items)
    }
  })

  // The program queues `pending`'s call and may stop at the perform before handing it over: the handler answers the run
  // instead of resuming it, so a call still queued then belongs to no run and never starts, whether the answer is copied
  // out at once or by the program's own `toJSON`.
  for (const [name, prelude, expected] of [
    ["copied at once", "", { a: 1 }],
    [
      "copied by the program's toJSON",
      `Object.defineProperty(Object.prototype, "toJSON", { value() { return { ...this, seen: true } }, configurable: true })`,
      { a: 1, seen: true },
    ],
  ] as const) {
    it(`never starts the calls the program queued before the perform (${name})`, async () => {
      const events: Array<string> = []
      const job = Host.durableFn<number>({
        start: () => {
          events.push("start")
          return 7
        },
        wait: async (token) => {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return token * 3
        },
        cancel: () => {
          events.push("cancel")
        },
      })
      const runtime = ForkScript.make({
        globals: () => ({ job }),
        fx: () => ({
          "Gate.ask": Host.fx(async () => {
            events.push("answer")
            return { a: 1 }
          }),
        }),
      })
      const out = await runtime.execute(`
        ${prelude}
        const Gate = Fx.define("Gate")
        const first = await job()
        const pending = job()
        return Gate.ask(first)`)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(out).toMatchObject({ ok: true, value: expected })
      expect(events[0]).toBe("start")
      expect(events.slice(events.indexOf("answer"))).not.toContain("start")
    })
  }
})
