import { describe, expect, it } from "bun:test"
import { EffScript, Host } from "../src/index.js"

const runTS = async (code: string, options?: Parameters<typeof EffScript.make>[0]) => {
  const runtime = EffScript.make(options)
  const result = await runtime.execute(code)
  if (!result.ok) {
    throw new Error(`Program failed (${result.error.kind}): ${result.error.message}`)
  }
  return result.value
}

describe("Audit Regressions (All 17 Soundness & Security Fixes)", () => {
  it("1. isolates guest Effect.deserialize from live intrinsics, anchors, and code cache on malformed payloads", async () => {
    const val = await runTS(`
      const enc = new TextEncoder()
      const testReject = (obj: unknown) => {
        try {
          Effect.deserialize(enc.encode(JSON.stringify(obj)))
          return "UNEXPECTED_OK"
        } catch (e: any) {
          return e.name + ":" + e.message
        }
      }

      // (a) Attempt to overwrite live Array.prototype via '@' record
      const protoErr = testReject({
        format: "effscript-continuation-v2",
        units: {},
        roots: [["r", 0]],
        records: [{ t: "@", n: "Array.prototype", c: "Obj", f: [], p: null, x: false, o: [] }],
      })

      // (b) Attempt to target live Vm / VmScheduler / anchored Map
      const vmErr = testReject({
        format: "effscript-continuation-v2",
        units: {},
        roots: [["r", 0]],
        records: [{ t: "Vm", f: [] }],
      })
      const schedErr = testReject({
        format: "effscript-continuation-v2",
        units: {},
        roots: [["r", 0]],
        records: [{ t: "VmScheduler", f: [] }],
      })
      const mapAnchorErr = testReject({
        format: "effscript-continuation-v2",
        units: {},
        roots: [["r", 0]],
        records: [{ t: "Map", a: "globals", e: [] }],
      })

      // (c) Non-continuation root rejected cleanly
      const nonContErr = testReject({
        format: "effscript-continuation-v2",
        units: {},
        roots: [["r", 0]],
        records: [{ t: "Object", e: ["a", 1] }],
      })

      // (d) Invalid bytecode opcode in units rejected BEFORE committing
      const badOpErr = testReject({
        format: "effscript-continuation-v2",
        units: {
          "deadbeef00000000": [{
            source: { id: "unit:deadbeef00000000", hash: "deadbeef00000000" },
            index: 0, name: "evil", flags: 0, length: 0, params: 0, locals: 0,
            localNames: [], upvalNames: [], maxStack: 1,
            code: [0xff], consts: [], handlers: [], captures: [],
            finallies: [], finallyOffsets: [], sites: [],
          }],
        },
        roots: [["r", 0]],
        records: [{ t: "Object", e: [] }],
      })

      // (e) Verify live Array.prototype and Promise scheduler are 100% unharmed!
      const mapped = [1, 2, 3].map((x) => x * 10)
      const asyncOk = await Promise.resolve("scheduler-alive")

      return { protoErr, vmErr, schedErr, mapAnchorErr, nonContErr, badOpErr, mapped, asyncOk }
    `)

    const v = val as Record<string, any>
    expect(v.protoErr).toContain("forbidden type '@'")
    expect(v.vmErr).toContain("forbidden type 'Vm'")
    expect(v.schedErr).toContain("forbidden type 'VmScheduler'")
    expect(v.mapAnchorErr).toContain("anchored Map")
    expect(v.nonContErr).toContain("not a Continuation")
    expect(v.badOpErr).toContain("unknown opcode")
    expect(v.mapped).toEqual([10, 20, 30])
    expect(v.asyncOk).toBe("scheduler-alive")
  })

  it("2. preserves nested handler transactional isolation ([1, 1] after outer + inner multi-shot)", async () => {
    const val = await runTS(`
      const Outer = Effect.op("Outer")
      const Inner = Effect.op("Inner")
      return Effect.handle(() => {
        return Effect.handle(() => {
          let count = 0
          Effect.perform(Outer, null)
          Effect.perform(Inner, null)
          count++
          return count
        }, {
          [Inner](_a: unknown, k: any) {
            return [k.resume(null), k.resume(null)]
          },
        })
      }, {
        [Outer](_a: unknown, k: any) {
          return k.resume(null)
        },
      })
    `)
    expect(val).toEqual([1, 1])
  })

  it("3. isolates answer promises across async multi-shot resumptions ([6, 10])", async () => {
    const runtime = EffScript.make({
      globals: () => ({
        tick: Host.fn(async () => {
          await new Promise((r) => setTimeout(r, 5))
          return "ticked"
        }),
      }),
    })
    const res = await runtime.execute(`
      const Choose = Effect.op("Choose")
      const pair = await Effect.handle(async () => {
        await tick()
        const x = Effect.perform(Choose, null)
        return x * 2
      }, {
        async [Choose](_a: unknown, k: any) {
          const a = await k.resume(3)
          const b = await k.resume(5)
          return [a, b]
        },
      })
      return pair
    `)
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value).toEqual([6, 10])
  })

  it("4. propagates handlers across await 0 (already-settled), .then(), .catch(), and .finally()", async () => {
    const val = await runTS(`
      const Add = Effect.op("Add")
      const Log = Effect.op("Log")
      const logs: string[] = []

      const fromAwaitZero = await Effect.handle(async () => {
        await 0
        return Effect.perform(Add, 10)
      }, {
        [Add](x: number, k: any) { return k.resume(x + 5) },
      })

      const fromThen = await Effect.handle(() => {
        return Promise.resolve(20).then((n) => Effect.perform(Add, n))
      }, {
        [Add](x: number, k: any) { return k.resume(x + 7) },
      })

      const fromCatch = await Effect.handle(() => {
        return Promise.reject(30).catch((n) => Effect.perform(Add, n))
      }, {
        [Add](x: number, k: any) { return k.resume(x + 3) },
      })

      const fromFinally = await Effect.handle(() => {
        return Promise.resolve(99).finally(() => {
          Effect.perform(Log, "in-finally")
        })
      }, {
        [Log](msg: string, k: any) {
          logs.push(msg)
          return k.resume(undefined)
        },
      })

      return { fromAwaitZero, fromThen, fromCatch, fromFinally, logs }
    `)
    expect(val).toEqual({
      fromAwaitZero: 15,
      fromThen: 27,
      fromCatch: 33,
      fromFinally: 99,
      logs: ["in-finally"],
    })
  })

  it("5. restores outer scheduler when abandoning an Effect.runDelimited computation without resuming k", async () => {
    const val = await runTS(`
      const Stop = Effect.op("Stop")
      const inner = Effect.handle(() => {
        return Effect.runDelimited(async () => {
          await Promise.resolve(1)
          return Effect.perform(Stop, null)
        })
      }, {
        [Stop]() {
          return 7
        },
      })
      const outer = await Promise.resolve(3)
      return { inner, outer }
    `)
    expect(val).toEqual({ inner: 7, outer: 3 })
  })

  it("6 & 16. preserves closures created after cross-program deserialization AND BigInt / special number constants", async () => {
    const runtime = EffScript.make()
    const progA = await runtime.execute(`
      const Pause = Effect.op("Pause")
      const bytes = Effect.handle(() => {
        const base: number = Effect.perform(Pause, null)
        // New closure created AFTER resume + BigInt literal + special number constants!
        const doubled = [base, base + 1].map((n) => n * 2)
        const big = 23n + BigInt(base)
        const negZero = Object.is(-0, -0)
        const inf = Infinity
        return { doubled, big: big.toString(), negZero, inf: String(inf) }
      }, {
        [Pause](_a: unknown, k: any) {
          return Array.from(k.toBytes())
        },
      })
      return bytes
    `)
    expect(progA.ok).toBe(true)
    if (!progA.ok) return

    const progB = await runtime.execute(
      `
      const k = Continuation.fromBytes(new Uint8Array(bytes))
      return k.resume(10)
      `,
      { bindings: { bytes: progA.value } },
    )
    expect(progB.ok).toBe(true)
    if (progB.ok) {
      expect(progB.value).toEqual({
        doubled: [20, 22],
        big: "33",
        negZero: true,
        inf: "Infinity",
      })
    }
  })

  it("7. enforces linear guards across k.clone(), sequential linear performs, and second-perform forks", async () => {
    const val = await runTS(`
      const Step = Effect.op("Step")

      // (a) k.clone() refuses cloning a oneShotOnly guard without onFork
      const cloneBlocked = Effect.handle(() => {
        const tx = Effect.guard({ name: "tx", oneShotOnly: true })
        const r = Effect.perform(Step, 1)
        tx.release()
        return r
      }, {
        [Step](_n: number, k: any) {
          let err = ""
          try {
            k.clone()
          } catch (e: any) {
            err = e.message
          }
          const ok = k.resume("once")
          return { err, ok }
        },
      })

      // (b) Sequential 1-shot performs with a linear guard SUCCEED, and forking on the 2nd perform is STILL blocked!
      const seqResult = Effect.handle(() => {
        const tx = Effect.guard({ name: "seq-tx", oneShotOnly: true })
        const a = Effect.perform(Step, 1)
        const b = Effect.perform(Step, 2)
        tx.release()
        return a + ":" + b
      }, {
        [Step](n: number, k: any) {
          if (n === 1) return k.resume("first")
          const ok = k.resume("second")
          let secondForkErr = ""
          try {
            k.resume("forbidden-fork-on-step-2")
          } catch (e: any) {
            secondForkErr = e.message
          }
          return { ok, secondForkErr }
        },
      })

      // (c) k.clone() with onFork shares shot count so k.resume + cloned.resume fires onFork(#2)
      const forkEvents: string[] = []
      const cloneFork = Effect.handle(() => {
        const g = Effect.guard({
          name: "forkable",
          onFork(info: any) { forkEvents.push(info.op + "#" + info.shot) },
        })
        const v = Effect.perform(Step, 0)
        g.release()
        return v
      }, {
        [Step](_n: number, k: any) {
          const k2 = k.clone()
          return [k.resume("A"), k2.resume("B")]
        },
      })

      return { cloneBlocked, seqResult, forkEvents, cloneFork }
    `)

    expect(val).toEqual({
      cloneBlocked: {
        err: "Cannot clone continuation holding one-shot resource 'tx'.",
        ok: "once",
      },
      seqResult: {
        ok: "first:second",
        secondForkErr: "Resource 'seq-tx' is one-shot only and cannot be forked across multi-shot resumption.",
      },
      forkEvents: ["Step#2"],
      cloneFork: ["A", "B"],
    })
  })

  it("8. runs onAbort hooks even when a finally block throws or returns during k.abort()", async () => {
    const val = await runTS(`
      const Pause = Effect.op("Pause")
      const log: string[] = []

      // (a) finally throws during k.abort(): onAbort MUST still run and error propagates!
      let caughtFromFinally = ""
      Effect.handle(() => {
        const g = Effect.guard({
          name: "g-throw",
          onAbort(r: unknown) { log.push("onAbort:throw:" + String(r)) },
        })
        try {
          Effect.perform(Pause, 1)
        } finally {
          log.push("finally:throwing")
          throw new Error("cleanup-boom")
        }
        g.release()
      }, {
        [Pause](_a: unknown, k: any) {
          try {
            k.abort("cancel-1")
          } catch (e: any) {
            caughtFromFinally = e.message
          }
        },
      })

      // (b) finally executes 'return' during k.abort(): onAbort MUST still run and abort finishes cleanly!
      let abortCompleted = false
      Effect.handle(() => {
        const g = Effect.guard({
          name: "g-return",
          onAbort(r: unknown) { log.push("onAbort:return:" + String(r)) },
        })
        try {
          Effect.perform(Pause, 2)
        } finally {
          log.push("finally:returning")
          return "override"
        }
        g.release()
      }, {
        [Pause](_a: unknown, k: any) {
          k.abort("cancel-2")
          abortCompleted = k.aborted
        },
      })

      return { log, caughtFromFinally, abortCompleted }
    `)

    expect(val).toEqual({
      log: ["finally:throwing", "onAbort:throw:cancel-1", "finally:returning", "onAbort:return:cancel-2"],
      caughtFromFinally: "cleanup-boom",
      abortCompleted: true,
    })
  })

  it("9 & 10. enforces suspend eligibility on Host.effect, replays idempotent calls, and cancels hung Host.effect on timeout/signal", async () => {
    // (a) Non-suspendable in-flight host call blocks Host.effect capture with SuspendError
    const blockingRuntime = EffScript.make({
      globals: () => ({
        fastTick: Host.fn(async () => "tick", { type: "async", idempotent: true }),
        nonIdempotent: Host.fn(
          (_args, call) =>
            new Promise<string>((resolve) => {
              call.signal.addEventListener("abort", () => resolve("aborted"), { once: true })
            }),
          { type: "async" },
        ),
      }),
      effects: () => ({
        "Gate.pause": Host.effect(async (_arg, k) => {
          return await k.resume("ok")
        }),
      }),
    })
    const blockedRes = await blockingRuntime.execute(`
      const p = nonIdempotent()
      await fastTick() // flush host queue so nonIdempotent is genuinely running in flight!
      const Gate = defineEffect("Gate", { pause: () => returns<string>() })
      const v = Gate.pause()
      return v + ":" + (await p)
    `)
    expect(blockedRes.ok).toBe(false)
    if (!blockedRes.ok) {
      expect(blockedRes.error.message).toContain("non-suspendable host calls")
    }

    // (b) Idempotent in-flight host call replays cleanly across Host.effect capture/resume!
    let idempotentCalls = 0
    const replayRuntime = EffScript.make({
      globals: () => ({
        fastTick: Host.fn(async () => "tick", { type: "async", idempotent: true }),
        fetchData: Host.fn(
          async () => {
            idempotentCalls++
            await new Promise((r) => setTimeout(r, 25))
            return "data-ok"
          },
          { type: "async", idempotent: true },
        ),
      }),
      effects: () => ({
        "Gate.pause": Host.effect(async (_arg, k) => {
          const r = await k.resume("resumed")
          return r.ok ? r.value : "err"
        }),
      }),
    })
    const replayRes = await replayRuntime.execute(`
      const p = fetchData()
      await fastTick() // fetchData is now genuinely 'running' in flight when Gate.pause() captures!
      const Gate = defineEffect("Gate", { pause: () => returns<string>() })
      const v = Gate.pause()
      return v + ":" + (await p)
    `)
    expect(replayRes.ok).toBe(true)
    if (replayRes.ok) expect(replayRes.value).toBe("resumed:data-ok")
    expect(idempotentCalls).toBeGreaterThanOrEqual(2)

    // (c) timeoutMs cancels a hung Host.effect handler promptly and aborts its Call.signal!
    let signalAborted = false
    const timeoutRuntime = EffScript.make({
      limits: { timeoutMs: 60 },
      effects: () => ({
        "Gate.hang": Host.effect((_arg, _k, call) => {
          return new Promise(() => {
            call.signal.addEventListener("abort", () => {
              signalAborted = true
            })
          })
        }),
      }),
    })
    const started = Date.now()
    const timeoutRes = await timeoutRuntime.execute(`
      const Gate = defineEffect("Gate", { hang: () => returns<void>() })
      Gate.hang()
    `)
    const elapsed = Date.now() - started
    expect(timeoutRes.ok).toBe(false)
    if (!timeoutRes.ok) expect(timeoutRes.error.kind).toBe("TimeoutExceeded")
    expect(signalAborted).toBe(true)
    expect(elapsed).toBeLessThan(1500)
  })

  it("11. makes lexical Effect.op genuinely unforgeable by plain strings and hides nonce from .key", async () => {
    const val = await runTS(`
      const Secret = Effect.op("Secret")
      const leakedKey = Secret.key
      const leakedStr = String(Secret)

      const forgedKeyErr = Effect.handle(() => {
        try {
          return Effect.perform(leakedKey, "forged")
        } catch (e: any) {
          return e.name + ":" + e.message
        }
      }, {
        [Secret]() { return "BREACH" },
      })

      const forgedStrErr = Effect.handle(() => {
        try {
          return Effect.perform(leakedStr, "forged")
        } catch (e: any) {
          return e.name + ":" + e.message
        }
      }, {
        [Secret]() { return "BREACH" },
      })

      const legitimate = Effect.handle(() => Effect.perform(Secret, "real"), {
        [Secret](v: string, k: any) { return k.resume("ok:" + v) },
      })

      return { leakedKey, forgedKeyErr, forgedStrErr, legitimate }
    `)

    const v = val as Record<string, string>
    expect(v.leakedKey).toBe("<lexical:Secret>")
    expect(v.forgedKeyErr).toBe("UnhandledEffectError:Unhandled effect: <lexical:Secret>")
    expect(v.forgedStrErr.startsWith("UnhandledEffectError:")).toBe(true)
    expect(v.legitimate).toBe("ok:real")
  })

  it("12. clones exotic built-ins (URL, URLSearchParams, Headers, Buffer, TextDecoder) across transactional branches", async () => {
    const val = await runTS(`
      const Branch = Effect.op("Branch")
      return Effect.handle(() => {
        const u = new URL("https://effscript.dev/path?a=1")
        const h = new Headers({ "x-tag": "base" })
        const b = Buffer.from("hello")
        const td = new TextDecoder()

        const side = Effect.perform(Branch, null)
        if (side === "left") {
          u.searchParams.set("a", "LEFT")
          h.set("x-tag", "LEFT")
          b[0] = 0x58 // 'X'
        } else {
          u.searchParams.set("a", "RIGHT")
          h.set("x-tag", "RIGHT")
          b[0] = 0x59 // 'Y'
        }
        return {
          side,
          url: u.toString(),
          hdr: h.get("x-tag"),
          buf: td.decode(b),
        }
      }, {
        [Branch](_a: unknown, k: any) {
          return [k.resume("left"), k.resume("right")]
        },
      })
    `)

    expect(val).toEqual([
      { side: "left", url: "https://effscript.dev/path?a=LEFT", hdr: "LEFT", buf: "Xello" },
      { side: "right", url: "https://effscript.dev/path?a=RIGHT", hdr: "RIGHT", buf: "Yello" },
    ])
  })

  it("13. preserves k.throw() semantics when a resource guard onFork hook runs on the 2nd shot", async () => {
    const val = await runTS(`
      const Pause = Effect.op("Pause")
      const events: string[] = []
      const res = Effect.handle(() => {
        const g = Effect.guard({
          name: "res",
          onFork(info: any) { events.push("fork#" + info.shot) },
        })
        try {
          const v = Effect.perform(Pause, null)
          g.release()
          return "normal:" + v
        } catch (e: any) {
          g.release()
          return "caught:" + String(e)
        }
      }, {
        [Pause](_a: unknown, k: any) {
          const r1 = k.resume("ok")
          const r2 = k.throw("oops")
          return [r1, r2]
        },
      })
      return { events, res }
    `)

    expect(val).toEqual({
      events: ["fork#2"],
      res: ["normal:ok", "caught:oops"],
    })
  })

  it("14 & 15. preserves exact arities in defineEffect (0-arg, defaults, rest, array-arg) and Effect.collector default return", async () => {
    const val = await runTS(`
      const Ops = defineEffect("Ops", {
        zero: () => returns<number>(),
        withDefaults: (a?: number, b?: number) => returns<number>(),
        variadic: (...xs: number[]) => returns<number>(),
        singleArray: (xs: string[]) => returns<string>(),
      })

      const h = Effect.handler(Ops, {
        zero(k: any) {
          // 0-arg op: handler receives ONLY (k), not (undefined, k)!
          return k.resume(arguments.length)
        },
        withDefaults(a = 10, b = 20, k: any) {
          return k.resume(a + b)
        },
        variadic(...all: any[]) {
          const k = all.pop()
          return k.resume(all.reduce((acc, n) => acc + n, 0))
        },
        singleArray(xs: string[], k: any) {
          return k.resume(Array.isArray(xs) ? xs.join("-") : "NOT_ARRAY")
        },
      })

      const arities = Handlers.use(h).run(() => ({
        zeroArgsLen: Ops.zero(),
        defaults: Ops.withDefaults(),
        restSum: Ops.variadic(1, 2, 3, 4),
        arrayIntact: Ops.singleArray(["a", "b", "c"]),
      }))

      // Empty Effect.collector defaults return(v) => [v], and two stacked collectors nest to number[][]!
      const PickA = defineEffect("PickA", { pick: <T>(xs: T[]) => returns<T>() })
      const PickB = defineEffect("PickB", { pick: <T>(xs: T[]) => returns<T>() })

      const emptyCollector = Effect.collector(PickA, {})
      const single = Handlers.use(emptyCollector).run(() => 5)

      const colA = Effect.collector(PickA, {
        pick(xs: any[], k: any) { return xs.flatMap((x) => k.resume(x)) },
      })
      const colB = Effect.collector(PickB, {
        pick(xs: any[], k: any) { return xs.flatMap((x) => k.resume(x)) },
      })
      const stacked = Handlers.use(colA).use(colB).run(() => PickA.pick([1, 2]) * 10 + PickB.pick([3, 4]))

      return { arities, single, stacked }
    `)

    expect(val).toEqual({
      arities: {
        zeroArgsLen: 1, // only (k)!
        defaults: 30,
        restSum: 10,
        arrayIntact: "a-b-c",
      },
      single: [5],
      stacked: [
        [13, 14],
        [23, 24],
      ],
    })
  })

  it("17. keeps the root package src/index.ts completely free of the optional 'effect' dependency", async () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
        import { EffScript } from "./src/index.ts";
        const rt = EffScript.make();
        const res = await rt.execute("1 + 2");
        if (!res.ok || res.value !== 3) process.exit(2);
        // Verify 'effect' was never loaded into require.cache
        const loadedEffect = Object.keys(require.cache).some((k) => k.includes("/node_modules/effect/"));
        console.log(JSON.stringify({ ok: res.ok, value: res.value, loadedEffect }));
        `,
      ],
      { cwd: "/home/stephen/Documents/Personal/effscript" },
    )
    expect(proc.exitCode).toBe(0)
    const out = JSON.parse(new TextDecoder().decode(proc.stdout).trim())
    expect(out).toEqual({ ok: true, value: 3, loadedEffect: false })
  })
})
