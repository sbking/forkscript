import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { ForkScript, type GuestContext, Host, Runtime } from "../src/index.js"
import { buildId } from "../src/snapshot.js"
import { finishExecution, reuseRule, type Setup, startProgram } from "../src/runtime/execute.js"
import { Interpreter } from "../src/runtime/interpreter.js"
import { createBuiltins } from "../src/runtime/intrinsics.js"
import { makeSetup, type Options } from "../src/runtime/options.js"
import { openSealed, seal } from "../src/runtime/seal.js"
import { digestDifference, realmDigest } from "./realm-digest.js"
import { Effect } from "effect"
import { ForkScript as EffectForkScript } from "../src/effect/index.js"
import { guestSourceProgram, privatePrefix } from "../src/runtime/guest-function.js"

// ForkScript's effects, worlds and continuations on the upstream features they meet: native callback loops,
// DataView, runtimes reused between runs, the compile cache and `Host.observe`.

const roundTrip = process.env.FORKSCRIPT_ROUNDTRIP === "1"

const value = async (code: string, options?: Parameters<typeof Runtime.make>[0]) => {
  const result = await Runtime.make(options).execute(code)
  if (!result.ok) throw new Error(`${result.error.kind}: ${result.error.message}`)
  return result.value
}

// A body run under a handler whose `Choose` clause resumes the continuation once per value in `shots`.
const forked = (body: string, shots: ReadonlyArray<unknown>, isolate: boolean) => `
  const Choose = Fx.op("Choose")
  return Fx.handle(() => { ${body} }, {
    [Choose](_, k) { return ${JSON.stringify(shots)}.map((shot) => k.resume(shot)) },
  }, { isolate: ${isolate} })`

describe("multi-shot resumes inside native callback loops", () => {
  for (const isolate of [true, false]) {
    describe(`isolate: ${isolate}`, () => {
      test("map", async () => {
        const body = "return [1, 2, 3].map((x) => (x === 2 ? Fx.perform(Choose) : x * 10))"
        expect(await value(forked(body, ["a", "b"], isolate))).toEqual([
          [10, "a", 30],
          [10, "b", 30],
        ])
      })

      test("filter", async () => {
        const body = "return [1, 2, 3, 4].filter((x) => (x === 2 ? Fx.perform(Choose) : x !== 1))"
        expect(await value(forked(body, [true, false], isolate))).toEqual([
          [2, 3, 4],
          [3, 4],
        ])
      })

      test("flatMap", async () => {
        const body = "return [1, 2, 3].flatMap((x) => (x === 2 ? Fx.perform(Choose) : [x]))"
        expect(await value(forked(body, [[7, 8], []], isolate))).toEqual([
          [1, 7, 8, 3],
          [1, 3],
        ])
      })

      test("Array.from", async () => {
        const body = "return Array.from([1, 2, 3], (x) => (x === 2 ? Fx.perform(Choose) : x))"
        expect(await value(forked(body, ["a", "b"], isolate))).toEqual([
          [1, "a", 3],
          [1, "b", 3],
        ])
      })

      test("sort", async () => {
        // The first comparison picks the direction; each shot sorts its own working copy with it.
        const body = `
          const xs = [3, 1, 4, 5, 2]
          let dir = 0
          const sorted = xs.sort((a, b) => {
            if (dir === 0) dir = Fx.perform(Choose)
            return dir * (a - b)
          })
          return sorted.join(",")`
        expect(await value(forked(body, [1, -1], isolate))).toEqual(["1,2,3,4,5", "5,4,3,2,1"])
      })

      test("reduce, some and find", async () => {
        const body = `
          const sum = [1, 2, 3].reduce((s, x) => s + (x === 2 ? Fx.perform(Choose) : x), 0)
          return [sum, [1, 2, 3].some((x) => x === 3 && sum > 10), [5, 6, 7].find((x) => x * sum > 80)]`
        expect(await value(forked(body, [10, 20], isolate))).toEqual([
          [14, true, 6],
          [24, true, 5],
        ])
      })

      test("Map and Set forEach", async () => {
        // Each shot's loop goes on from where it was captured; with shared objects the log is one array.
        const body = `
          const log = []
          new Map([[1, "a"], [2, "b"], [3, "c"]]).forEach((v, key) => log.push(key === 2 ? Fx.perform(Choose) : v))
          new Set(["x", "y"]).forEach((v) => log.push(v))
          return log.join("")`
        expect(await value(forked(body, ["P", "Q"], isolate))).toEqual(
          isolate ? ["aPcxy", "aQcxy"] : ["aPcxy", "aPcxyQcxy"],
        )
      })
    })
  }

  test("a continuation captured inside a loop survives toBytes and resumes in each import", async () => {
    const code = `
      const Choose = Fx.op("Choose")
      return Fx.handle(() => [1, 2, 3].filter((x) => (x === 2 ? Fx.perform(Choose) : true)).map((x) => x * 2), {
        [Choose](_, k) {
          const bytes = k.toBytes()
          return [Continuation.fromBytes(bytes).resume(true), Continuation.fromBytes(bytes).resume(false)]
        },
      })`
    expect(await value(code)).toEqual([
      [2, 4, 6],
      [2, 6],
    ])
  })
})

describe("DataView and the buffers it shares, across forked worlds", () => {
  test("a write through a DataView in one shot never reaches another", async () => {
    const code = `
      const Choose = Fx.op("Choose")
      const shots = Fx.handle(() => {
        const buffer = new ArrayBuffer(8)
        const view = new DataView(buffer, 2, 4)
        const bytes = new Uint8Array(buffer)
        view.setUint16(0, 0x0102)
        const v = Fx.perform(Choose)
        view.setUint8(2, v)
        view.setInt8(3, -v)
        return { view, bytes, buffer }
      }, { [Choose](_, k) { return [k.resume(7), k.resume(9), k.clone().resume(11)] } })
      return shots.map(({ view, bytes, buffer }) => [
        view.getUint16(0), view.getUint8(2), view.getInt8(3), Array.from(bytes),
        view.buffer === buffer, bytes.buffer === buffer, view.byteOffset, view.byteLength,
      ])`
    const shot = (v: number) => [258, v, -v, [0, 0, 1, 2, v, 256 - v, 0, 0], true, true, 2, 4]
    expect(await value(code)).toEqual([shot(7), shot(9), shot(11)])
  })

  test("a view made before the handler is the program's, shared by every shot", async () => {
    const code = `
      const Choose = Fx.op("Choose")
      const view = new DataView(new ArrayBuffer(2))
      const seen = Fx.handle(() => {
        const v = Fx.perform(Choose)
        view.setUint8(v, view.getUint8(v) + 1)
        return view.getUint8(0) + view.getUint8(1)
      }, { [Choose](_, k) { return [k.resume(0), k.resume(1), k.resume(0)] } })
      return [seen, view.getUint8(0), view.getUint8(1)]`
    expect(await value(code)).toEqual([[1, 2, 3], 2, 1])
  })

  test("a continuation holding a DataView moves through bytes", async () => {
    const code = `
      const Choose = Fx.op("Choose")
      return Fx.handle(() => {
        const view = new DataView(new ArrayBuffer(4))
        view.setUint8(0, 5)
        const v = Fx.perform(Choose)
        view.setUint8(1, v)
        return [view.getUint8(0), view.getUint8(1), view.byteLength]
      }, {
        [Choose](_, k) {
          const bytes = k.toBytes()
          return [Continuation.fromBytes(bytes).resume(1), Continuation.fromBytes(bytes).resume(2)]
        },
      })`
    expect(await value(code)).toEqual([
      [5, 1, 4],
      [5, 2, 4],
    ])
  })
})

describe("runtimes reused between runs", () => {
  let shared: typeof reuseRule.shared
  let released: typeof reuseRule.released
  const handedOn: Array<Interpreter<unknown>> = []
  beforeEach(() => {
    shared = reuseRule.shared
    released = reuseRule.released
    reuseRule.shared = []
    reuseRule.released = (ctx) => handedOn.push(ctx)
    handedOn.length = 0
  })
  afterEach(() => {
    reuseRule.shared = shared
    reuseRule.released = released
  })

  const exportBytes = `
    const Choose = Fx.op("Choose")
    return Fx.handle(() => Fx.perform(Choose) + 1, { [Choose](_, k) { return Array.from(k.toBytes()) } })`
  const importBytes = (bytes: ReadonlyArray<number>) => `
    try { return Continuation.fromBytes(new Uint8Array(${JSON.stringify(bytes)})).resume(41) } catch (e) { return e.message }`

  test("a run's host effects, continuation key and globals never reach the next run of another runtime", async () => {
    const a = ForkScript.make({ continuationKey: "key-a", fx: () => ({ "Dice.roll": (n: number) => n * 10 }) })
    const b = ForkScript.make({ continuationKey: "key-b", fx: () => ({ "Coin.flip": () => "heads" }) })
    const first = await a.execute(`
      var leaked = Fx.define("Dice").roll(4)
      const exported = (() => { ${exportBytes} })()
      return [leaked, exported]`)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const [rolled, bytes] = first.value as [number, Array<number>]
    expect(rolled).toBe(40)
    const second = await b.execute(`
      const out = [typeof leaked, Fx.define("Coin").flip()]
      try { Fx.define("Dice").roll(1); out.push("rolled") } catch (e) { out.push("no dice") }
      out.push((() => { ${importBytes(bytes)} })())
      return out`)
    expect(second).toMatchObject({ ok: true, value: ["undefined", "heads", "no dice", expect.stringContaining("authentication failed")] })
    // The same runtime served both runs (only a round trip, which restores into a new runtime, keeps it from that).
    if (!roundTrip) expect(handedOn.length >= 2 && handedOn[0] === handedOn[1]).toBe(true)
    // `a`'s bytes still restore in `a`, on whichever runtime it is given.
    expect(await a.execute(importBytes(bytes))).toMatchObject({ ok: true, value: 42 })
  })

  test("runtime.run gets its input and the VM's own Fx on a reused runtime", async () => {
    const rt = ForkScript.make({ globals: () => ({ Fx: "shadowed" }) })
    const guest = (ctx: GuestContext, input: { n: number }) => [typeof ctx.Fx.define, input.n * 2]
    expect(await rt.run(guest, { n: 1 })).toMatchObject({ ok: true, value: ["function", 2] })
    expect(await rt.run(guest, { n: 2 })).toMatchObject({ ok: true, value: ["function", 4] })
    expect(await rt.execute("return [typeof Fx, typeof input]")).toMatchObject({ ok: true, value: ["string", "undefined"] })
    if (!roundTrip) expect(handedOn.length).toBe(3)
  })

  test("a run of handlers, multi-shot worlds and continuation bytes hands on built-ins as made", async () => {
    reuseRule.shared = undefined
    const setup: Setup<never> = makeSetup({ fx: () => ({ "Log.line": (s: string) => s.length }) } as Options)
    const run = (code: string) => finishExecution(startProgram(setup, code).run())
    expect(await run("return 1")).toMatchObject({ ok: true })
    const before = setup.idle?.[0]
    expect(before).toBeInstanceOf(Interpreter)
    const attack = `
      const Choose = Fx.op("Choose")
      const State = Fx.define("State")
      const out = Fx.handle(() => [1, 2].map((x) => (x === 2 ? x + Fx.perform(Choose) : x)), {
        [Choose](_, k) { return [k.resume(1), k.clone().resume(2), Continuation.fromBytes(k.toBytes()).resume(3)] },
      })
      const counted = Fx.stack(Fx.handler(State, { get: () => 5 })).run(() => State.get())
      const sched = await Fx.runDelimited(async () => { await null; return Fx.define("Log").line("abc") })
      return [out, counted, sched, String(Fx.Schedule)]`
    expect(await run(attack)).toMatchObject({ ok: true, value: [[[1, 3], [1, 4], [1, 5]], 5, 3, "Fx.Schedule"] })
    if (roundTrip) return
    expect(setup.idle?.[0]).toBe(before)
    expect(digestDifference(realmDigest(new Interpreter({ builtins: createBuiltins() })), realmDigest(before!))).toBeUndefined()
  })
})

describe("compile and the compile cache with TypeScript", () => {
  test("the cache keeps original source and separates both modes, even for identical text", async () => {
    const ts = ForkScript.make()
    const js = Runtime.make()
    const text = "const n: number = 41\ninterface Unused { a: string }\nreturn n + 1"
    const first = ts.compile(text)
    const again = ts.compile(text)
    if (!first.ok || !again.ok) throw new Error("did not compile")
    expect(again.value).toBe(first.value)
    expect(first.value.code).toBe(text)
    expect(first.value.typescript).toBe(true)
    expect(first.value.ast.type).toBe("Program")
    expect(first.value.ast.body.length).toBeGreaterThan(0)
    expect(js.compile(text)).toMatchObject({ ok: false, error: { kind: "ParseError" } })
    const plain = "return x + 1"
    const a = ts.compile(plain)
    const b = js.compile(plain)
    if (!a.ok || !b.ok) throw new Error("did not compile")
    expect(a.value).not.toBe(b.value)
    expect(a.value.globals).toEqual(["x"])
    expect(b.value.typescript).toBe(false)
    expect(ts.compile(plain, { typescript: false })).toEqual(b)
    expect(await js.execute(first.value)).toMatchObject({ ok: true, value: 42 })
    expect(await ts.execute(text)).toMatchObject({ ok: true, value: 42 })
  })

  test("a TypeScript syntax error is a ParseError, never cached", () => {
    const ts = ForkScript.make()
    for (let i = 0; i < 2; i++) expect(ts.compile("const x: = 1")).toMatchObject({ ok: false, error: { kind: "ParseError" } })
  })
})

describe("guest source and named startup options", () => {
  test("the two presets honor an explicit false and default to TypeScript even with an undefined option", async () => {
    const code = "const n: number = 6; n * 7"
    const plain = Runtime.make()
    expect((await plain.execute(code)).ok).toBe(false)
    const sdk = ForkScript.make({ typescript: undefined })
    expect((await sdk.execute(code)).ok).toBe(true)
    expect((await sdk.program(code, { typescript: false }).run()).ok).toBe(false)
    const fx = EffectForkScript.make({ typescript: undefined })
    expect((await Effect.runPromise(fx.execute(code))).ok).toBe(true)
    expect((await Effect.runPromise(fx.execute(code, { typescript: false }))).ok).toBe(false)
    expect(ForkScript.make({ typescript: false }).compile(code).ok).toBe(false)
    expect(EffectForkScript.make({ typescript: false }).compile(code).ok).toBe(false)
  })

  test("only the trusted wrapper can supply private bindings, including on reuse", async () => {
    const options = { runId: "task", bindings: { visible: 42 }, privates: { intrinsics: [], input: ["visible", -1] } }
    const code = "return visible"
    const rt = Runtime.make({ globals: (run) => { run.metadata = run.id; return {} } })
    expect(await rt.execute(code, options)).toEqual({ ok: true, value: 42, metadata: "task" })
    expect(await rt.program(code, options).run()).toEqual({ ok: true, value: 42, metadata: "task" })
    expect(await Effect.runPromise(EffectForkScript.make().execute(code, options))).toMatchObject({ ok: true, value: 42 })
  })

  test("the wrapper accepts one function initializer and preserves its source", async () => {
    const options = { typescript: true, prefix: privatePrefix() }
    for (const source of ["() => 0); extra(); (() => 1", "() => 0), b = (() => 1", "class C {}", "get x() {}"]) {
      expect(() => guestSourceProgram(source, "", undefined, options)).toThrow("standalone function expression")
    }
    const source = "function café(guest: unknown) {\r\n  /* hello */ return [café.toString(), String(café)]\r\n}"
    const guest = guestSourceProgram(source, "café", undefined, options)
    expect(await ForkScript.make().execute(guest.code, {
      bindings: Object.fromEntries(guest.privates.intrinsics.map(([name]) => [name, null])),
    })).toMatchObject({ ok: true, value: [source, source] })
  })
})

// Keep the former fifth arguments in distinct slots. These calls are checked by tsc, never run.
const checkStartup = (setup: Setup<never>) => {
  const privates = { intrinsics: [] }
  startProgram(setup, "return 1", { privates, typescript: false, bindings: {}, runId: "ok" })
  // @ts-expect-error a public program cannot provide private input
  Runtime.make().program("return 1", { privates })
  // @ts-expect-error a mode is not a private binding
  startProgram(setup, "return 1", { privates: true })
  // @ts-expect-error a private binding is not a mode
  startProgram(setup, "return 1", { typescript: privates })
  // @ts-expect-error five positional arguments are no longer callable
  startProgram(setup, "return 1", {}, "id", true)
}
void checkStartup

describe("continuation bytes are bound to their format and build", () => {
  const key = new TextEncoder().encode("bound-key")
  const exportCode = `
    const Choose = Fx.op("Choose")
    return Fx.handle(() => Fx.perform(Choose) * 2, { [Choose](_, k) { return Array.from(k.toBytes()) } })`

  test("bytes from another build or the v1 format are refused before they are decoded", async () => {
    const rt = ForkScript.make({ continuationKey: key })
    const exported = await rt.execute(exportCode)
    if (!exported.ok) throw new Error(exported.error.message)
    const bytes = new Uint8Array(exported.value as Array<number>)
    const opened = openSealed(key, "forkscript-continuation-v2", bytes)
    if (!opened.ok) throw new Error(opened.reason)
    const payload = JSON.parse(new TextDecoder().decode(opened.payload))
    expect(payload).toMatchObject({ format: "forkscript-continuation-v2", build: buildId() })
    const reseal = (domain: string, edit: (p: Record<string, unknown>) => void) => {
      const copy = structuredClone(payload)
      edit(copy)
      return Array.from(seal(key, domain, new TextEncoder().encode(JSON.stringify(copy))))
    }
    const attempt = (b: ReadonlyArray<number>) =>
      rt.execute(`try { return Continuation.fromBytes(new Uint8Array(${JSON.stringify(b)})).resume(21) } catch (e) { return e.message }`)
    expect(await attempt(Array.from(bytes))).toMatchObject({ ok: true, value: 42 })
    expect(await attempt(reseal("forkscript-continuation-v2", (p) => (p.build = "0.0.0+other")))).toMatchObject({
      ok: true,
      value: expect.stringContaining("another build"),
    })
    expect(
      await attempt(reseal("forkscript-continuation-v1", (p) => (p.format = "forkscript-continuation-v1"))),
    ).toMatchObject({ ok: true, value: expect.stringContaining("authentication failed") })
  })
})

describe("Host.observe alongside Host.fx", () => {
  test("an observed durable function and a Host.fx stop in one run, with the call in flight across the stop", async () => {
    const events: Array<string> = []
    const job = Host.durableFn<number>({
      start: () => 7,
      wait: async (token) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return token * 3
      },
      cancel: () => {},
    })
    const runtime = ForkScript.make({
      globals: () => ({
        job: Host.observe(job, {
          before: (call) => {
            events.push(`before ${call.args.length}`)
          },
          after: (_call, ended) => {
            events.push(`after ${ended.status}`)
          },
        }),
      }),
      fx: () => ({
        "Gate.ask": Host.fx(async (question: number, k) => {
          events.push(`fx ${question}`)
          const resumed = await k.resume(question + 1)
          return resumed.ok ? resumed.value : resumed.error.message
        }),
      }),
    })
    const result = await runtime.execute(`
      const Gate = Fx.define<{ ask(n: number): number }>("Gate")
      const first = await job()
      const pending = job()
      const answer = Gate.ask(first)
      return [first, answer, await pending, await job()]`)
    expect(result).toMatchObject({ ok: true, value: [21, 22, 21, 21] })
    expect(events.filter((event) => event.startsWith("fx"))).toEqual(["fx 21"])
    expect(events.filter((event) => event.startsWith("after")).every((event) => event === "after success")).toBe(true)
    expect(events.filter((event) => event.startsWith("before")).length).toBeGreaterThanOrEqual(3)
  })
})

describe("a suspended Array.fromAsync mapper", () => {
  for (const isolate of [true, false]) {
    for (const input of ["[1, 2, 3]", "{ length: 3, 0: 1, 1: 2, 2: 3 }"]) {
      test(`maps ${input} once per shot (isolate: ${isolate})`, async () => {
        const result = await value(`
          const pick = Fx.op("map")
          return await Fx.handle(
            () => Array.fromAsync(${input}, (v, i) => i === 1 ? Fx.perform(pick, v) : v),
            {
              [pick]: async (v, k) => {
                const a = await k.resume(v + 5)
                const b = await k.resume(v + 6)
                return [a, b, a === b]
              },
            },
            { isolate: ${isolate} }
          )`)
        expect(result).toEqual([[1, 7, 3], [1, 8, 3], false])
      })
    }
  }
})
