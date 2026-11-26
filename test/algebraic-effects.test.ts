import { describe, expect, it } from "bun:test"
import { Context, Effect as Fx } from "effect"
import { Host, Runtime, toBytes } from "../src/index.js"
import { Host as EffectHost, Runtime as EffectRuntime } from "../src/effect/index.js"

const run = async (code: string, options?: Parameters<typeof Runtime.make>[0]) => {
  const runtime = Runtime.make(options)
  const result = await runtime.execute(code)
  if (!result.ok) {
    throw new Error(`Program failed (${result.error.kind}): ${result.error.message}`)
  }
  return result.value
}

describe("Algebraic Effects & Transactional Delimited Continuations", () => {
  it("supports abort, tail-resumptive, post-resume wrapping, and return clauses", async () => {
    const val = await run(`
      const Ask = Effect.op("Ask")
      const Abort = Effect.op("Abort")
      const Log = Effect.op("Log")

      // 1. Abort (never resumes)
      const aborted = Effect.handle(() => {
        const x = 1 + Effect.perform(Abort, "boom")
        return x + 999
      }, {
        [Abort](msg, _k) { return "stopped:" + msg },
      })

      // 2. Post-resume transformation + return clause
      const wrapped = Effect.handle(() => {
        Effect.perform(Log, "a")
        const n = Effect.perform(Ask, 20)
        Effect.perform(Log, "b")
        return n + 2
      }, {
        return(v) { return { result: v, logs: [] } },
        [Ask](x, k) { return k.resume(x * 2) },
        [Log](msg, k) {
          const out = k.resume(undefined)
          return { result: out.result, logs: [msg, ...out.logs] }
        },
      })

      return { aborted, wrapped }
    `)

    expect(val).toEqual({
      aborted: "stopped:boom",
      wrapped: { result: 42, logs: ["a", "b"] },
    })
  })

  it("supports k.throw() running try/catch/finally inside the suspended continuation", async () => {
    const val = await run(`
      const Fetch = Effect.op("Fetch")
      const events = []

      const res = Effect.handle(() => {
        try {
          events.push("before")
          const data = Effect.perform(Fetch, "/secret")
          events.push("unreachable:" + data)
          return data
        } catch (err) {
          events.push("caught:" + err)
          return "recovered:" + err
        } finally {
          events.push("finally")
        }
      }, {
        [Fetch](url, k) {
          return k.throw("403:" + url)
        },
      })

      return { res, events }
    `)

    expect(val).toEqual({
      res: "recovered:403:/secret",
      events: ["before", "caught:403:/secret", "finally"],
    })
  })

  it("suspends and multi-shot forks straight through Array.prototype.map and reduce", async () => {
    const val = await run(`
      const Choose = Effect.op("Choose")

      const allMapped = Effect.handle(() => {
        return [10, 20].map((x) => x + Effect.perform(Choose, [1, 2]))
      }, {
        return(v) { return [v] },
        [Choose](opts, k) {
          const out = []
          for (const opt of opts) out.push(...k.resume(opt))
          return out
        },
      })

      return allMapped
    `)

    expect(val).toEqual([
      [11, 21],
      [11, 22],
      [12, 21],
      [12, 22],
    ])
  })

  it("isolates mutable closures, arrays, Maps, and Sets per branch while sharing outer & Effect.shared state", async () => {
    const val = await run(`
      const Choose = Effect.op("Choose")
      const outerTrace = []
      const branchCounter = Effect.shared(0)

      const branches = Effect.handle(() => {
        let sum = 0
        const path = []
        const seen = new Map()

        const a = Effect.perform(Choose, [1, 2])
        sum += a
        path.push(a)
        seen.set("a", a)
        outerTrace.push("a:" + a)

        const b = Effect.perform(Choose, [10, 20])
        sum += b
        path.push(b)
        seen.set("b", b)
        branchCounter.value++

        return { sum, path, map: [...seen.entries()] }
      }, {
        return(v) { return [v] },
        [Choose](choices, k) {
          const acc = []
          for (const c of choices) acc.push(...k.resume(c))
          return acc
        },
      })

      return { branches, outerTrace, leaves: branchCounter.value }
    `)

    expect(val).toEqual({
      branches: [
        { sum: 11, path: [1, 10], map: [["a", 1], ["b", 10]] },
        { sum: 21, path: [1, 20], map: [["a", 1], ["b", 20]] },
        { sum: 12, path: [2, 10], map: [["a", 2], ["b", 10]] },
        { sum: 22, path: [2, 20], map: [["a", 2], ["b", 20]] },
      ],
      outerTrace: ["a:1", "a:2"],
      leaves: 4,
    })
  })

  it("respects nested handler scopes and shallow handlers", async () => {
    const val = await run(`
      const Outer = Effect.op("Outer")
      const Inner = Effect.op("Inner")
      const Ping = Effect.op("Ping")

      // Nested: inner handler performs Outer; unhandled Outer in body bubbles past inner
      const nested = Effect.handle(() => {
        return Effect.handle(() => {
          const a = Effect.perform(Inner, 5)
          const b = Effect.perform(Outer, 10)
          return a + b
        }, {
          [Inner](x, k) {
            const boost = Effect.perform(Outer, x)
            return k.resume(boost + 1)
          },
        })
      }, {
        [Outer](x, k) { return k.resume(x * 10) },
      })

      // Shallow: handles first Ping only, second Ping bubbles to outer handler
      const shallowRes = Effect.handle(() => {
        return Effect.shallow(() => {
          const p1 = Effect.perform(Ping, "first")
          const p2 = Effect.perform(Ping, "second")
          return [p1, p2]
        }, {
          [Ping](arg, k) { return k.resume("inner:" + arg) },
        })
      }, {
        [Ping](arg, k) { return k.resume("outer:" + arg) },
      })

      return { nested, shallowRes }
    `)

    expect(val).toEqual({
      nested: 151, // Inner(5) -> Outer(5)=50 -> +1=51; Outer(10)=100 -> 151
      shallowRes: ["inner:first", "outer:second"],
    })
  })

  it("enforces oneShot: true when requested", async () => {
    const val = await run(`
      const Once = Effect.op("Once")
      try {
        Effect.handle(() => Effect.perform(Once, 1), {
          [Once](v, k) {
            k.resume(v)
            k.resume(v + 1)
          },
        }, { oneShot: true })
        return "should-have-thrown"
      } catch (e) {
        return e.name + ":" + e.message.includes("one-shot")
      }
    `)

    expect(val).toBe("TypeError:true")
  })

  it("runs a cooperative round-robin coroutine scheduler purely in guest JS", async () => {
    const val = await run(`
      const Yield = Effect.op("Yield")
      const Fork = Effect.op("Fork")

      function runScheduler(main) {
        const queue = []
        const log = []

        function spawn(thunk) {
          Effect.handle(thunk, {
            [Yield](label, k) {
              log.push("yield:" + label)
              queue.push(() => k.resume(undefined))
            },
            [Fork](childThunk, k) {
              queue.push(() => spawn(childThunk))
              return k.resume(undefined)
            },
          })
        }

        spawn(main)
        while (queue.length > 0) {
          const next = queue.shift()
          next()
        }
        return log
      }

      return runScheduler(() => {
        Effect.perform(Fork, () => {
          Effect.perform(Yield, "B1")
          Effect.perform(Yield, "B2")
        })
        Effect.perform(Yield, "A1")
        Effect.perform(Yield, "A2")
      })
    `)

    expect(val).toEqual(["yield:A1", "yield:B1", "yield:A2", "yield:B2"])
  })

  it("provides unforgeable lexical capabilities and sub-agent overlay/budget attenuation", async () => {
    const val = await run(`
      // 1. Two independent Effect.op("Secret") calls cannot forge or intercept each other
      const SecretA = Effect.op("Secret")
      const SecretB = Effect.op("Secret")
      const capabilityCheck = Effect.handle(() => {
        return Effect.handle(() => Effect.perform(SecretA, "ok"), {
          [SecretB](_v, _k) { return "FORGED!" },
        })
      }, {
        [SecretA](v, k) { return k.resume("legit:" + v) },
      })

      // 2. Parent agent wraps untrusted sub-agent: virtual overlay FS + hard LLM budget via wildcard/specific handlers
      const FSWrite = Effect.named("FS.write")
      const FSRead = Effect.named("FS.read")
      const LLM = Effect.named("LLM.call")

      function untrustedSubAgent() {
        Effect.perform(FSWrite, { path: "notes.txt", data: "draft-1" })
        const r1 = Effect.perform(LLM, "step 1")
        Effect.perform(FSWrite, { path: "notes.txt", data: r1 })
        const r2 = Effect.perform(LLM, "step 2")
        const r3 = Effect.perform(LLM, "step 3 - exceeds budget!")
        Effect.perform(FSWrite, { path: "notes.txt", data: r3 })
        return r2 + r3
      }

      const overlay = new Map()
      const audit = []
      let llmCalls = 0
      const outcome = Effect.handle(untrustedSubAgent, {
        [FSWrite]({ path, data }, k) {
          audit.push("write:" + path)
          overlay.set(path, data)
          return k.resume(true)
        },
        [FSRead](path, k) {
          return k.resume(overlay.get(path) ?? null)
        },
        [LLM](prompt, k) {
          audit.push("llm:" + prompt)
          llmCalls++
          if (llmCalls > 2) return { status: "budget_exceeded", calls: llmCalls }
          return k.resume("ans(" + prompt + ")")
        },
        return(v) { return { status: "ok", value: v } },
      })

      return {
        capabilityCheck,
        outcome,
        overlay: [...overlay.entries()],
        audit,
      }
    `)

    expect(val).toEqual({
      capabilityCheck: "legit:ok",
      outcome: { status: "budget_exceeded", calls: 3 },
      overlay: [["notes.txt", "ans(step 1)"]],
      audit: ["write:notes.txt", "llm:step 1", "write:notes.txt", "llm:step 2", "llm:step 3 - exceeds budget!"],
    })
  })

  it("propagates handlers cleanly across async/await boundaries (including multiple awaits & aborts)", async () => {
    const val = await run(
      `
      const Transform = Effect.op("Transform")
      const Stop = Effect.op("Stop")

      const okRes = await Effect.handle(async () => {
        const a = await delay(10)
        const b = Effect.perform(Transform, a)
        const c = await delay(b)
        const d = Effect.perform(Transform, c)
        return d + 1
      }, {
        return(v) { return v * 100 },
        [Transform](x, k) { return k.resume(x * 2) },
      })

      const abortedRes = await Effect.handle(async () => {
        const a = await delay(5)
        const b = Effect.perform(Stop, a)
        return b + 999
      }, {
        [Stop](x, _k) { return "aborted-after-await:" + x },
      })

      return { okRes, abortedRes }
    `,
      {
        globals: () => ({
          delay: Host.fn(
            ([n]) => new Promise((resolve) => setTimeout(() => resolve(Number(n)), 2)),
            { type: "async" },
          ),
        }),
      },
    )

    // a=10 -> b=20 -> c=20 -> d=40 -> +1=41 -> return(*100) = 4100
    expect(val).toEqual({
      okRes: 4100,
      abortedRes: "aborted-after-await:5",
    })
  })

  it("serializes a delimited continuation with content-addressed bytecode and resumes it in a DIFFERENT program with hot-swapped handlers", async () => {
    // Program A captures a delimited continuation mid-computation (with local mutable state!) and exports it as base64 bytes.
    const programA = `
      const AskHuman = Effect.named("AskHuman")
      const Format = Effect.named("Format")

      function workflow(prefix) {
        let count = 1
        const items = [prefix]
        const approval = Effect.perform(AskHuman, "deploy v2?")
        count += 10
        items.push(approval)
        return Effect.perform(Format, { count, items })
      }

      const bytes = Effect.handle(() => workflow("init"), {
        [AskHuman](_question, k) {
          return Effect.serialize(k).toBase64()
        },
      })
      return bytes
    `

    // Continuation bytes are sealed with the runtime's continuation key: runtimes that move them between each other
    // (other processes, workers) share one.
    const continuationKey = "shared-continuation-key-for-this-test"
    const runtimeA = Runtime.make({ continuationKey })
    const resA = await runtimeA.execute(programA)
    expect(resA.ok).toBe(true)
    if (!resA.ok) throw new Error(resA.error.message)
    const serializedBase64 = resA.value as string
    expect(typeof serializedBase64).toBe("string")
    expect(serializedBase64.length).toBeGreaterThan(100)

    // Program B has ZERO copy of Program A's source code!
    // It deserializes `k` and resumes it TWICE under a brand-new hot-swapped `Format` handler!
    const programB = `
      const Format = Effect.named("Format")
      const raw = Uint8Array.fromBase64(savedContinuation)
      const k = Effect.deserialize(raw)

      const branch1 = Effect.handle(() => k.resume("APPROVED"), {
        [Format](payload, kf) { return kf.resume("V2-PROD:" + payload.count + ":" + payload.items.join("/")) },
      })
      const branch2 = Effect.handle(() => k.resume("REJECTED"), {
        [Format](payload, kf) { return kf.resume("V2-AUDIT:" + payload.count + ":" + payload.items.join("/")) },
      })
      return { branch1, branch2, used: k.used, op: k.op }
    `

    const runtimeB = Runtime.make({ continuationKey })
    const resB = await runtimeB.execute(programB, { bindings: { savedContinuation: serializedBase64 } })
    expect(resB.ok).toBe(true)
    if (!resB.ok) throw new Error(resB.error.message)

    // A runtime with another key refuses the bytes before decoding anything.
    const foreign = await Runtime.make().execute(programB, { bindings: { savedContinuation: serializedBase64 } })
    expect(foreign.ok).toBe(false)
    if (!foreign.ok) expect(foreign.error.message).toContain("authentication failed")

    expect(resB.value).toEqual({
      branch1: "V2-PROD:11:init/APPROVED",
      branch2: "V2-AUDIT:11:init/REJECTED",
      used: 2,
      op: "AskHuman",
    })
  })

  it("bridges unhandled guest effects to colorless async Host Comodels (Promise API & Effect TS Layers)", async () => {
    // 1. Promise API: async host effect comodel called WITHOUT await inside guest!
    const promiseVal = await run(
      `
      const AskLLM = Effect.named("AskLLM")
      // Colorless! No async/await needed in guest code!
      const live = Effect.perform(AskLLM, "hello")
      // Guest can still locally intercept/mock the exact same effect for a dry-run!
      const mocked = Effect.handle(() => Effect.perform(AskLLM, "hello"), {
        [AskLLM](prompt, k) { return k.resume("MOCK:" + prompt) },
      })
      return { live, mocked }
    `,
      {
        effects: () => ({
          AskLLM: async (prompt: unknown) => {
            await new Promise((r) => setTimeout(r, 2))
            return `LLM(${String(prompt)})`
          },
        }),
      },
    )

    expect(promiseVal).toEqual({
      live: "LLM(hello)",
      mocked: "MOCK:hello",
    })

    // 2. Effect TS API: unhandled guest effects propagate Effect TS Context.Service requirements!
    class ModelService extends Context.Service<ModelService, { readonly complete: (p: string) => string }>()(
      "ModelService",
    ) {}

    const fxRuntime = EffectRuntime.make({
      effects: () => ({
        AskLLM: EffectHost.fn(([prompt]) =>
          Fx.map(ModelService, (svc) => svc.complete(String(prompt))),
        ),
      }),
    })

    const fxResult = await Fx.runPromise(
      Fx.provideService(
        fxRuntime.execute(`
          const AskLLM = Effect.named("AskLLM")
          return [1, 2].map((n) => Effect.perform(AskLLM, "q" + n))
        `),
        ModelService,
        { complete: (p) => `effect-layer:${p}` },
      ),
    )

    expect(fxResult.ok).toBe(true)
    if (fxResult.ok) {
      expect(fxResult.value).toEqual(["effect-layer:q1", "effect-layer:q2"])
    }
  })

  it("powers Loom-style exhaustive concurrency checking in plain guest JS", async () => {
    const val = await run(`
      // Loom-style exhaustive interleaving explorer catching a classic lost-update race!
      const Choose = Effect.op("Choose")
      const Yield = Effect.op("Yield")

      const allInterleavings = Effect.handle(() => {
        const state = { balance: 100 }

        function steppable(fn) {
          return Effect.handle(() => ({ done: true, value: fn() }), {
            [Yield](tag, k) { return { done: false, tag, k } },
          })
        }

        const t1 = steppable(() => {
          Effect.perform(Yield, "T1:start")
          const cur = state.balance
          Effect.perform(Yield, "T1:write")
          state.balance = cur + 10
        })
        const t2 = steppable(() => {
          Effect.perform(Yield, "T2:start")
          const cur = state.balance
          Effect.perform(Yield, "T2:write")
          state.balance = cur + 25
        })
        const active = [t1, t2]
        const order = []
        while (active.some((t) => !t.done)) {
          const ready = []
          for (let i = 0; i < active.length; i++) if (!active[i].done) ready.push(i)
          const idx = Effect.perform(Choose, ready)
          order.push(active[idx].tag)
          active[idx] = active[idx].k.resume(undefined)
        }
        return { balance: state.balance, order }
      }, {
        return(v) { return [v] },
        [Choose](options, k) {
          const out = []
          for (const opt of options) out.push(...k.resume(opt))
          return out
        },
      })

      const balances = [...new Set(allInterleavings.map((r) => r.balance))].sort((a, b) => a - b)
      return { count: allInterleavings.length, balances }
    `)

    // 4 choose 2 = 6 interleavings:
    // Serial orders give 135; interleaved orders suffer lost-update bug giving 110 or 125!
    expect(val).toEqual({
      count: 6,
      balances: [110, 125, 135],
    })
  })

  it("survives whole-VM suspend/resume while holding live Continuations in guest variables", async () => {
    const code = `
      const Ask = Effect.op("Ask")
      const savedK = Effect.handle(() => {
        const a = Effect.perform(Ask, "q1")
        return a * 10
      }, {
        [Ask](_q, k) { return k },
      })
      const hostVal = await waitForHost()
      return [savedK.resume(hostVal), savedK.resume(hostVal + 1)]
    `

    const waiting = Runtime.make({
      globals: () => ({
        waitForHost: Host.fn(() => new Promise(() => {}), { type: "async", idempotent: true }),
      }),
    })
    const prog = waiting.program(code)
    const running = prog.run()
    await new Promise((r) => setTimeout(r, 10))
    const suspended = await prog.suspend()
    await running
    expect(suspended.ok).toBe("suspended")
    if (suspended.ok !== "suspended") throw new Error("expected suspended")

    const bytes = toBytes(suspended.state)
    const resumed = Runtime.make({
      globals: () => ({
        waitForHost: Host.fn(() => 7, { type: "async", idempotent: true }),
      }),
    })
    const result = await resumed.resume(bytes).run()
    expect(result.ok).toBe(true)
    if (result.ok === true) {
      expect(result.value).toEqual([70, 80])
    }
  })

  it("runs Tree-of-Thought speculative agent search & checks Bauer algebraic state laws", async () => {
    const val = await run(`
      // 1. Tree-of-Thought speculative agent search over plain straight-line agent code
      const Propose = Effect.op("Propose")
      const Evaluate = Effect.op("Evaluate")
      const evals = Effect.shared(0)

      function agent() {
        const steps = []
        const approach = Effect.perform(Propose, { stage: "plan", options: ["brute", "dp"] })
        steps.push(approach)
        const impl = Effect.perform(Propose, {
          stage: "code",
          options: approach === "dp" ? ["memo", "tabulate"] : ["naive"],
        })
        steps.push(impl)
        const score = Effect.perform(Evaluate, steps)
        return { steps, score }
      }

      const explored = Effect.handle(agent, {
        return(v) { return [v] },
        [Propose](req, k) {
          const out = []
          for (const opt of req.options) out.push(...k.resume(opt))
          return out
        },
        [Evaluate](steps, k) {
          evals.value++
          const score = steps[0] === "dp" ? (steps[1] === "tabulate" ? 98 : 85) : 30
          return k.resume(score)
        },
      })
      const best = explored.reduce((a, b) => (b.score > a.score ? b : a))

      // 2. Bauer's State Algebraic Law Checker (get-get, put-get, put-put)
      const Get = Effect.op("Get")
      const Put = Effect.op("Put")

      function runState(init, body, buggy = false) {
        let s = init
        return Effect.handle(body, {
          [Get](_, k) {
            if (buggy) s = s + 1 // violates get-get law!
            return k.resume(s)
          },
          [Put](next, k) {
            s = next
            return k.resume(undefined)
          },
        })
      }

      function checkStateLaws(runner) {
        const getGet = JSON.stringify(runner(5, () => [Effect.perform(Get), Effect.perform(Get)])) ===
                       JSON.stringify(runner(5, () => { const x = Effect.perform(Get); return [x, x] }))
        const putGet = runner(0, () => { Effect.perform(Put, 42); return Effect.perform(Get) }) === 42
        const putPut = runner(0, () => { Effect.perform(Put, 1); Effect.perform(Put, 9); return Effect.perform(Get) }) ===
                       runner(0, () => { Effect.perform(Put, 9); return Effect.perform(Get) })
        return { getGet, putGet, putPut, allPassed: getGet && putGet && putPut }
      }

      return {
        best,
        evalCount: evals.value,
        goodLaws: checkStateLaws((i, b) => runState(i, b, false)),
        buggyLaws: checkStateLaws((i, b) => runState(i, b, true)),
      }
    `)

    expect(val).toEqual({
      best: { steps: ["dp", "tabulate"], score: 98 },
      evalCount: 3,
      goodLaws: { getGet: true, putGet: true, putPut: true, allPassed: true },
      buggyLaws: { getGet: false, putGet: false, putPut: true, allPassed: false },
    })
  })
})
