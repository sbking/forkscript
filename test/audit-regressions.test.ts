import { describe, expect, it } from "bun:test"
import path from "node:path"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { EffScript, Host } from "../src/index.js"
import { openSealed, seal } from "../src/runtime/seal.js"
import { createBuiltins } from "../src/runtime/intrinsics.js"
import { Interpreter } from "../src/runtime/interpreter.js"
import { hostGlobals } from "../src/runtime/extensions.js"
import { parseProgram } from "../src/runtime/execute.js"
import { HostWork } from "../src/runtime/contract.js"
import { deserializeContinuation } from "../src/effects.js"
import { hostsId } from "../src/snapshot/snapshot.js"

const CONTINUATION_FORMAT = "effscript-continuation-v3"
const SHARED_KEY = "audit-shared-continuation-key"
const sharedKeyBytes = new TextEncoder().encode(SHARED_KEY)

/** Seals an arbitrary continuation payload with `SHARED_KEY`, as a runtime holding that key would. */
const sealPayload = (payload: unknown): Array<number> =>
  Array.from(seal(sharedKeyBytes, CONTINUATION_FORMAT, new TextEncoder().encode(JSON.stringify(payload))))

/** The JSON payload inside continuation bytes sealed with `SHARED_KEY`. */
const openPayload = (bytes: ReadonlyArray<number>): any => {
  const opened = openSealed(sharedKeyBytes, CONTINUATION_FORMAT, new Uint8Array(bytes))
  if (!opened.ok) throw new Error(opened.reason)
  return JSON.parse(new TextDecoder().decode(opened.payload))
}

const runTS = async (
  code: string,
  options?: Parameters<typeof EffScript.make>[0],
  bindings?: Readonly<Record<string, any>>,
) => {
  const runtime = EffScript.make(options)
  const result = await runtime.execute(code, bindings === undefined ? undefined : { bindings })
  if (!result.ok) {
    throw new Error(`Program failed (${result.error.kind}): ${result.error.message}`)
  }
  return result.value
}

describe("Audit Regressions (All 17 Soundness & Security Fixes)", () => {
  it("1. isolates guest Effect.deserialize from live intrinsics, anchors, and code cache on malformed payloads", async () => {
    // Defense in depth: payloads sealed with the runtime's own key still go through every structural check.
    const forged = {
      // (a) Attempt to overwrite live Array.prototype via '@' record
      protoErr: sealPayload({
        format: CONTINUATION_FORMAT,
        units: {},
        roots: [["r", 0]],
        records: [{ t: "@", n: "Array.prototype", c: "Obj", f: [], p: null, x: false, o: [] }],
      }),
      // (b) Attempt to target live Vm / VmScheduler / anchored Map
      vmErr: sealPayload({ format: CONTINUATION_FORMAT, units: {}, roots: [["r", 0]], records: [{ t: "Vm", f: [] }] }),
      schedErr: sealPayload({
        format: CONTINUATION_FORMAT,
        units: {},
        roots: [["r", 0]],
        records: [{ t: "VmScheduler", f: [] }],
      }),
      mapAnchorErr: sealPayload({
        format: CONTINUATION_FORMAT,
        units: {},
        roots: [["r", 0]],
        records: [{ t: "Map", a: "globals", e: [] }],
      }),
      // (c) Non-continuation root rejected cleanly
      nonContErr: sealPayload({
        format: CONTINUATION_FORMAT,
        units: {},
        roots: [["r", 0]],
        records: [{ t: "Object", e: ["a", 1] }],
      }),
      // (d) Invalid bytecode opcode in units rejected BEFORE committing
      badOpErr: sealPayload({
        format: CONTINUATION_FORMAT,
        units: {
          deadbeef00000000: [
            {
              source: { id: "unit:deadbeef00000000", hash: "deadbeef00000000" },
              index: 0, name: "evil", flags: 0, length: 0, params: 0, locals: 0,
              localNames: [], upvalNames: [], maxStack: 1,
              code: [0xff], consts: [], handlers: [], captures: [],
              finallies: [], finallyOffsets: [], sites: [],
            },
          ],
        },
        roots: [["r", 0]],
        records: [{ t: "Object", e: [] }],
      }),
    }

    const val = await runTS(
      `
      const testReject = (bytes: number[]) => {
        try {
          Effect.deserialize(new Uint8Array(bytes))
          return "UNEXPECTED_OK"
        } catch (e: any) {
          return e.name + ":" + e.message
        }
      }
      const out: Record<string, string> = {}
      for (const name of Object.keys(forged)) out[name] = testReject(forged[name])

      // Unauthenticated bytes (the old unsealed JSON format) are refused before anything is parsed
      out.unsealed = testReject(Array.from(new TextEncoder().encode(JSON.stringify({ format: "effscript-continuation-v2" }))))

      // Verify live Array.prototype and Promise scheduler are 100% unharmed!
      const mapped = [1, 2, 3].map((x) => x * 10)
      const asyncOk = await Promise.resolve("scheduler-alive")
      return { ...out, mapped, asyncOk }
      `,
      { continuationKey: SHARED_KEY },
      { forged },
    )

    const v = val as Record<string, any>
    expect(v.protoErr).toContain("forbidden type '@'")
    expect(v.vmErr).toContain("forbidden type 'Vm'")
    expect(v.schedErr).toContain("forbidden type 'VmScheduler'")
    expect(v.mapAnchorErr).toContain("anchored Map")
    expect(v.nonContErr).toContain("not a Continuation")
    expect(v.badOpErr).toContain("unknown opcode")
    expect(v.unsealed).toContain("not a sealed continuation envelope")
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

      // Every way to print the op gives its display name, never the capability nonce
      const printed = [String(Secret), Secret.toString(), \`\${Secret}\`, (Secret as any).valueOf()]
      const reserved = (() => {
        try {
          Effect.named("\\0eff-cap:00000000-0000-0000-0000-000000000000")
          return "UNEXPECTED_OK"
        } catch (e: any) {
          return e.message
        }
      })()

      return { leakedKey, leakedStr, forgedKeyErr, forgedStrErr, legitimate, printed, reserved }
    `)

    const v = val as Record<string, any>
    expect(v.leakedKey).toBe("<lexical:Secret>")
    expect(v.leakedStr).toBe("<lexical:Secret>")
    expect(v.printed).toEqual(Array(4).fill("<lexical:Secret>"))
    expect(v.forgedKeyErr).toBe("UnhandledEffectError:Unhandled effect: <lexical:Secret>")
    expect(v.forgedStrErr.startsWith("UnhandledEffectError:")).toBe(true)
    expect(v.legitimate).toBe("ok:real")
    expect(v.reserved).toContain("reserved lexical capability prefix")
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

  it("17. installs from a real packed tarball and runs with no 'effect' package present", async () => {
    const root = path.resolve(import.meta.dir, "..")
    const work = await mkdtemp(path.join(tmpdir(), "effscript-pack-"))
    try {
      const run = (cmd: Array<string>, cwd: string) => {
        const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" })
        if (proc.exitCode !== 0) {
          throw new Error(`${cmd.join(" ")} failed: ${proc.stderr.toString()}${proc.stdout.toString()}`)
        }
        return proc.stdout.toString()
      }
      // Stage the package as published (manifest, docs, and dist built from this checkout's src), then pack it.
      const stage = path.join(work, "stage")
      run(["mkdir", "-p", stage], work)
      for (const file of ["package.json", "README.md", "LICENSE"]) {
        await Bun.write(path.join(stage, file), Bun.file(path.join(root, file)))
      }
      run(["bun", "x", "tsc", "-p", path.join(root, "tsconfig.build.json"), "--outDir", path.join(stage, "dist")], root)
      run(["bun", "pm", "pack", "--destination", work], stage)
      const tarball = [...new Bun.Glob("*.tgz").scanSync(work)][0]
      expect(tarball).toBeDefined()

      // A clean consumer: the tarball extracted as node_modules/psychoscript, its one dependency, and nothing else.
      const consumer = path.join(work, "consumer")
      const installed = path.join(consumer, "node_modules", "psychoscript")
      run(["mkdir", "-p", installed], work)
      run(["tar", "-xzf", path.join(work, tarball!), "-C", installed, "--strip-components=1"], work)
      run(["cp", "-R", path.join(root, "node_modules", "acorn"), path.join(consumer, "node_modules", "acorn")], work)
      expect(await Bun.file(path.join(consumer, "node_modules", "effect", "package.json")).exists()).toBe(false)
      await Bun.write(path.join(consumer, "package.json"), JSON.stringify({ private: true, type: "module" }))
      await Bun.write(
        path.join(consumer, "example.mjs"),
        `
        import { EffScript } from "psychoscript"
        import { defineEffect } from "psychoscript/sdk"
        const rt = EffScript.make()
        const res = await rt.execute("const Ask = Effect.op('Ask'); return Effect.handle(() => 1 + Effect.perform(Ask, 2), { [Ask](n, k) { return k.resume(n) } })")
        let effectResolvable = true
        try {
          await import("effect")
        } catch {
          effectResolvable = false
        }
        console.log(JSON.stringify({ ok: res.ok, value: res.value, sdk: typeof defineEffect, effectResolvable }))
        `,
      )
      const out = JSON.parse(run([process.execPath, "--no-install", "example.mjs"], consumer).trim())
      expect(out).toEqual({ ok: true, value: 3, sdk: "function", effectResolvable: false })
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  }, 120_000)
})

// --- Re-audit of 2bed1b9: authenticated continuation envelopes, atomic import, async multi-shot, scheduler ownership,
// --- linear guards, host-effect durability, and SDK typing.


/** Runs plain-JS `code` to completion on a bare VM made with `ctx`, so a test can inspect the VM afterwards. */
const runOnVm = (ctx: Interpreter<never>, code: string): unknown => {
  const parsed = parseProgram(code)
  if (!parsed.ok) throw new Error(parsed.error.message)
  const vm = ctx.vm
  vm.start(parsed.source)
  for (let slices = 0; slices < 10_000; slices++) {
    const stop = vm.run()
    if (stop.kind === "slice") continue
    if (stop.kind !== "done") throw new Error(`VM stopped: ${stop.kind}`)
    if (!stop.completion.ok) throw new Error(`Program failed: ${String((stop.completion.error as any)?.value?.props?.get?.("message")?.value ?? stop.completion.error)}`)
    return stop.completion.value
  }
  throw new Error("VM did not finish")
}

/** A program (as plain JS) that captures a continuation inside nested handlers and returns its bytes as numbers. */
const EXPORT_NESTED = `
  const Outer = Effect.op("Outer")
  const Inner = Effect.op("Inner")
  return Effect.handle(() => {
    return Effect.handle(() => {
      const box = { n: 0 }
      const tag = Effect.perform(Outer, null)
      box.n++
      return tag + ":" + box.n
    }, {})
  }, {
    [Outer](_a, k) { return Array.from(k.toBytes()) },
  })
`

describe("Re-audit hardening of 2bed1b9", () => {
  it("R1. authenticates continuation bytes: tampered, truncated, and foreign-key bytes are refused; a shared key migrates", async () => {
    const exporter = EffScript.make({ continuationKey: SHARED_KEY })
    const exported = await exporter.execute(EXPORT_NESTED)
    expect(exported.ok).toBe(true)
    if (!exported.ok) return
    const bytes = exported.value as Array<number>

    const tampered = [...bytes]
    tampered[tampered.length - 3] ^= 1
    const restore = `
      const attempt = (b: number[]) => {
        try {
          const k = Continuation.fromBytes(new Uint8Array(b))
          return k.resume("ok")
        } catch (e: any) {
          return e.message
        }
      }
      return { legit: attempt(bytes), tampered: attempt(tampered), truncated: attempt(bytes.slice(0, 20)) }
    `
    // Another runtime holding the same key (another process or worker) restores them; tampering is caught first.
    const sameKey = await runTS(restore, { continuationKey: sharedKeyBytes.slice() }, { bytes, tampered })
    expect(sameKey).toEqual({
      legit: "ok:1",
      tampered: expect.stringContaining("authentication failed"),
      truncated: expect.stringContaining("not a sealed continuation envelope"),
    })
    // A runtime with its own random key refuses them.
    const otherKey = (await runTS(restore, undefined, { bytes, tampered })) as Record<string, string>
    expect(otherKey.legit).toContain("authentication failed")
    expect(() => EffScript.make({ continuationKey: "" })).toThrow(RangeError)
  })

  it("R1. rejects an import atomically: code caches, worlds, and scheduler counters are unchanged", async () => {
    const exporter = EffScript.make({ continuationKey: SHARED_KEY })
    const exported = await exporter.execute(EXPORT_NESTED)
    if (!exported.ok) throw new Error(exported.error.message)
    const bytes = exported.value as Array<number>

    const ctx = new Interpreter<never>({ builtins: createBuiltins(), continuationKey: sharedKeyBytes })
    // Warm the VM up with some worlds and promises of its own.
    runOnVm(ctx, `return Effect.handle(async () => { await null; return [1, 2].map((x) => x) }, {})`)
    const vm = ctx.vm
    const state = () => ({
      sources: [...vm.sourceCodes.keys()].sort(),
      codes: vm.codeByHash.size,
      worldCounter: vm.worldCounter,
      worldParents: [...vm.worldParents.entries()],
      nextID: vm.scheduler.nextID,
      pending: vm.scheduler.pending,
      parked: vm.scheduler.parked.size,
    })
    const before = state()

    // Authenticated but invalid after its code units staged and its graph decoded: negative shot count.
    const payload = openPayload(bytes)
    expect(Object.keys(payload.units).length).toBeGreaterThan(0)
    const contRecord = payload.records.find((r: any) => r.t === "ContinuationObj")
    contRecord.f[0] = -1
    expect(() => deserializeContinuation(vm, new Uint8Array(sealPayload(payload)))).toThrow("shot counts are invalid")
    expect(state()).toEqual(before)

    // Authenticated but with a forged lexical capability inside the graph.
    const forgedOp = openPayload(bytes)
    const opRecord = forgedOp.records.find((r: any) => r.t === "EffectOpObj" && r.f[2] === false)
    expect(opRecord).toBeDefined()
    opRecord.f[1] = "\0eff-cap:guessed"
    expect(() => deserializeContinuation(vm, new Uint8Array(sealPayload(forgedOp)))).toThrow("not a well-formed capability")
    expect(state()).toEqual(before)

    // Authenticated, but its imported bytecode holds a BigInt constant over the codec's bound.
    const bigConst = {
      format: CONTINUATION_FORMAT,
      units: {
        feedface00000000: [
          {
            source: { id: "unit:feedface00000000", hash: "feedface00000000" },
            index: 0, name: "huge", flags: 0, length: 0, params: 0, locals: 0,
            localNames: [], upvalNames: [], maxStack: 1,
            code: [1], consts: [["$b", "f".repeat(300_000)]], handlers: [], captures: [],
            finallies: [], finallyOffsets: [], sites: [],
          },
        ],
      },
      roots: [["r", 0]],
      records: [{ t: "Object", e: [] }],
    }
    expect(() => deserializeContinuation(vm, new Uint8Array(sealPayload(bigConst)))).toThrow("Invalid BigInt constant")
    expect(state()).toEqual(before)

    // A tampered envelope never reaches the decoder.
    const tampered = [...bytes]
    tampered[100] ^= 0xff
    expect(() => deserializeContinuation(vm, new Uint8Array(tampered))).toThrow("authentication failed")
    expect(state()).toEqual(before)

    // The genuine bytes import, and only then change the VM.
    const k = deserializeContinuation(vm, new Uint8Array(bytes))
    expect(k.opName).toBe("Outer")
    expect(vm.worldCounter).toBeGreaterThan(before.worldCounter)
    expect(vm.sourceCodes.size).toBeGreaterThan(before.sources.length)
  })

  it("R1. full-snapshot restore re-validates and re-hashes imported bytecode units", async () => {
    const exporter = EffScript.make({ continuationKey: SHARED_KEY })
    const exported = await exporter.execute(EXPORT_NESTED)
    if (!exported.ok) throw new Error(exported.error.message)

    const waiting = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<string>()
    const runtime = EffScript.make({
      continuationKey: SHARED_KEY,
      globals: () => ({
        gate: Host.durableFn({
          start: () => "g",
          wait: () => {
            waiting.resolve()
            return gate.promise
          },
          cancel: () => {},
        }),
      }),
    })
    const program = runtime.program(
      `
      const k = Continuation.fromBytes(new Uint8Array(bytes))
      const tag = await gate()
      return k.resume(tag)
      `,
      { bindings: { bytes: exported.value } },
    )
    const running = program.run()
    await waiting.promise
    const suspended = await program.suspend()
    await running
    if (suspended.ok !== "suspended") throw new Error("expected a suspended run")
    const saved = JSON.stringify(suspended.state)
    expect(saved).toContain("imported-unit")

    // Rewrites every saved copy of the imported unit's code.
    const tamper = (edit: (codes: Array<any>) => void) => {
      const state = JSON.parse(saved)
      const visit = (node: unknown): void => {
        if (!Array.isArray(node)) {
          if (node !== null && typeof node === "object") for (const v of Object.values(node)) visit(v)
          return
        }
        if (node[0] === "imported-unit" && Array.isArray(node[3])) edit(node[3])
        for (const item of node) visit(item)
      }
      visit(state)
      return state
    }
    const badOpcode = tamper((codes) => {
      codes[0].code[0] = 0xff
    })
    await expect(runtime.resume(badOpcode).run()).rejects.toThrow("unknown opcode")
    const otherConstant = tamper((codes) => {
      const withString = codes.find((c) => c.consts.some((k: unknown) => typeof k === "string"))
      const at = withString.consts.findIndex((k: unknown) => typeof k === "string")
      withString.consts[at] = withString.consts[at] + "-tampered"
    })
    await expect(runtime.resume(otherConstant).run()).rejects.toThrow("does not match its content hash")

    // The genuine state still resumes.
    const resumed = runtime.resume(JSON.parse(saved)).run()
    gate.resolve("go")
    expect(await resumed).toMatchObject({ ok: true, value: "go:1" })
  })

  it("R1. the writer enforces the reader's limits, and k.used survives a round trip", async () => {
    const val = await runTS(`
      const Pause = Effect.op("Pause")
      const tooBig = Effect.handle(() => {
        const many = Array.from({ length: 60000 }, (_, i) => ({ i }))
        Effect.perform(Pause, null)
        return many.length
      }, {
        [Pause](_a: unknown, k: any) {
          try {
            k.toBytes()
            return "UNEXPECTED_OK"
          } catch (e: any) {
            return e.name + ":" + e.message
          }
        },
      })

      const used = Effect.handle(() => Effect.perform(Pause, null) + 1, {
        [Pause](_a: unknown, k: any) {
          const first = k.resume(1)
          const restored = Continuation.fromBytes(k.toBytes())
          return { first, used: k.used, restoredUsed: restored.used, second: restored.resume(10) }
        },
      })

      const oneShot = Effect.handle(() => Effect.perform(Pause, null), {
        [Pause](_a: unknown, k: any) {
          k.resume(1)
          const restored = Continuation.fromBytes(k.toBytes())
          try {
            restored.resume(2)
            return "UNEXPECTED_OK"
          } catch (e: any) {
            return restored.used + ":" + e.message
          }
        },
      }, { oneShot: true })
      return { tooBig, used, oneShot }
    `)
    const v = val as Record<string, any>
    expect(v.tooBig).toStartWith("RangeError:")
    expect(v.tooBig).toContain("at most 50000 can be serialized")
    expect(v.used).toEqual({ first: 2, used: 1, restoredUsed: 1, second: 11 })
    expect(v.oneShot).toBe("1:Continuation for effect 'Pause' is one-shot and has already been resumed.")
  })

  it("R2. remaps donor worlds in their own namespace: colliding receiver world ids keep multi-shot isolation", async () => {
    const exporter = EffScript.make({ continuationKey: SHARED_KEY })
    const exported = await exporter.execute(EXPORT_NESTED)
    if (!exported.ok) throw new Error(exported.error.message)
    const val = await runTS(
      `
      // Fill this VM's low world ids with unrelated, flat handler worlds the donor's ids collide with.
      for (let i = 0; i < 24; i++) Effect.handle(() => i, {})
      const k = Continuation.fromBytes(new Uint8Array(bytes))
      return [k.resume("a"), k.resume("b"), k.clone().resume("c")]
      `,
      { continuationKey: SHARED_KEY },
      { bytes: exported.value },
    )
    expect(val).toEqual(["a:1", "b:1", "c:1"])
  })

  it("R3. an awaited helper performing after it wakes keeps the async body's post-await work on every shot", async () => {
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
      const helper = async () => {
        await tick()
        const v = Effect.perform(Choose, null)
        return v * 2
      }
      const result = await Effect.handle(async () => {
        const x = await helper()
        return x + 10
      }, {
        async [Choose](_a: unknown, k: any) {
          const a = await k.resume(3)
          const b = await k.resume(5)
          return [a, b]
        },
      })
      return result
    `)
    expect(res).toMatchObject({ ok: true, value: [16, 20] })
  })

  it("R4. a user-defined thenable's then (method or getter) runs under the active effect handlers", async () => {
    const val = await runTS(`
      const Ask = Effect.op("Ask")
      const handlers = { [Ask](n: number, k: any) { return k.resume(n + 1) } }
      const method = await Effect.handle(async () => {
        const thenable = { then(resolve: (v: number) => void) { resolve(Effect.perform(Ask, 2)) } }
        return (await thenable) * 10
      }, handlers)
      const getter = await Effect.handle(async () => {
        const thenable = {
          get then() {
            const base = Effect.perform(Ask, 3)
            return (resolve: (v: number) => void) => resolve(base + Effect.perform(Ask, 0))
          },
        }
        return (await thenable) * 10
      }, handlers)
      return { method, getter }
    `)
    expect(val).toEqual({ method: 30, getter: 50 })
  })

  it("R5. a reaction runs in the scheduler it was registered in, not the one that settles its promise", async () => {
    const val = await runTS(`
      let resolveOuter: (v: number) => void = () => {}
      const outer = new Promise<number>((r) => { resolveOuter = r })
      const log: string[] = []
      outer.then((v) => log.push("outer-reaction:" + v))
      const inside = Effect.runDelimited(async () => {
        resolveOuter(1)
        await null
        return log.length
      })
      await null
      await null
      return { inside, log }
    `)
    expect(val).toEqual({ inside: 0, log: ["outer-reaction:1"] })
  })

  it("R5. waking cloned frames in forked delimited queues clears their parked entries", () => {
    const ctx = new Interpreter<never>({ builtins: createBuiltins() })
    const value = runOnVm(
      ctx,
      `
      const out = Effect.explorePromises(async () => {
        const log = []
        const a = (async () => { await null; log.push("a") })()
        const b = (async () => { await null; log.push("b") })()
        await a
        await b
        return log.join("")
      })
      return out.map((o) => o.value).sort()
      `,
    )
    expect(value).toBeDefined()
    expect(JSON.stringify((value as any).items ?? value)).toContain("ab")
    expect(JSON.stringify((value as any).items ?? value)).toContain("ba")
    expect(ctx.vm.scheduler.parked.size).toBe(0)
  })

  it("R7. a guard keeps its owning world through outer resume, inner capture, and abort", async () => {
    const val = await runTS(`
      const Outer = Effect.op("Outer")
      const Inner = Effect.op("Inner")
      const log: string[] = []
      const result = Effect.handle(() => {
        return Effect.handle(() => {
          const g = Effect.guard({ name: "inner-g", onAbort(r: unknown) { log.push("abort:" + String(r)) } })
          Effect.perform(Outer, null)
          Effect.perform(Inner, null)
          g.release()
          return "done"
        }, {
          [Inner](_a: unknown, k: any) {
            k.abort("inner-cancel")
            return "inner-aborted"
          },
        })
      }, {
        [Outer](_a: unknown, k: any) { return k.resume(null) },
      })
      return { result, log }
    `)
    expect(val).toEqual({ result: "inner-aborted", log: ["abort:inner-cancel"] })
  })

  it("R8. k.abort() sees branch-local releases, and every onAbort hook runs even when one throws", async () => {
    const val = await runTS(`
      const Pause = Effect.op("Pause")
      const log: string[] = []

      // (a) A finally block releases its branch's guard: the barrier sees it, so onAbort does not run.
      Effect.handle(() => {
        const g = Effect.guard({ name: "rel", onAbort() { log.push("onAbort:rel") } })
        try {
          Effect.perform(Pause, 1)
        } finally {
          g.release()
          log.push("finally:released")
        }
      }, {
        [Pause](_a: unknown, k: any) { k.abort("x") },
      })

      // (b) The first hook throws: the second still runs, each guard is released as its hook runs, and the error surfaces.
      let caught = ""
      Effect.handle(() => {
        const g1: any = Effect.guard({
          name: "g1",
          onAbort() {
            log.push("g1:g2released=" + g2.released)
            throw new Error("g1-boom")
          },
        })
        const g2: any = Effect.guard({ name: "g2", onAbort() { log.push("g2:g1released=" + g1.released) } })
        Effect.perform(Pause, 2)
      }, {
        [Pause](_a: unknown, k: any) {
          try {
            k.abort("y")
          } catch (e: any) {
            caught = e.message
          }
        },
      })
      return { log, caught }
    `)
    expect(val).toEqual({
      log: ["finally:released", "g1:g2released=false", "g2:g1released=true"],
      caught: "g1-boom",
    })
  })

  it("R9. a durable call started before a Host.effect capture belongs to the exported continuation", async () => {
    let cancels = 0
    let starts = 0
    const pending = Promise.withResolvers<number>()
    const runtime = EffScript.make({
      globals: () => ({
        fastTick: Host.fn(async () => "tick", { type: "async", idempotent: true }),
        job: Host.durableFn({
          start: () => {
            starts++
            return "job-1"
          },
          wait: () => pending.promise,
          cancel: () => {
            cancels++
          },
        }),
      }),
      effects: () => ({
        // Exports the continuation and returns without resuming it.
        "Gate.pause": Host.effect((_arg, k) => ({ exported: Array.from(k.toBytes()) })),
      }),
    })
    const first = await runtime.execute(`
      const p = job()
      await fastTick()
      const Gate = defineEffect("Gate", { pause: () => returns<number>() })
      const v = Gate.pause()
      return v + (await p)
    `)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    // Ending the run that exported the continuation did not cancel the work the continuation waits on.
    expect(cancels).toBe(0)
    const resumed = runtime.resumeContinuation(new Uint8Array((first.value as any).exported), 5)
    pending.resolve(37)
    expect(await resumed).toMatchObject({ ok: true, value: 42 })
    expect(starts).toBe(1)
    expect(cancels).toBe(0)
  })

  it("R10. an abort that arrives while Host.effect work starts still stops that work", async () => {
    const controller = new AbortController()
    let stopped = false
    let handlerCalls = 0
    const runtime = EffScript.make({
      effects: () => ({
        "Gate.hang": Host.effect(() => {
          handlerCalls++
          return new HostWork(() => {
            controller.abort("cancel-during-start")
            return () => {
              stopped = true
            }
          })
        }),
      }),
    })
    const outcome = await runtime
      .execute(`const Gate = defineEffect("Gate", { hang: () => returns<void>() }); Gate.hang()`, {
        signal: controller.signal,
      })
      .then(
        () => "resolved",
        (error: any) => error?.name,
      )
    expect(outcome).toBe("AbortError")
    expect(handlerCalls).toBe(1)
    expect(stopped).toBe(true)
  })

  it("R-host-globals. snapshot fingerprints cover every real host global, whatever its name, but not effect comodels", () => {
    const make = (globals: Record<string, unknown>, effects: Array<readonly [string, unknown]> = []) =>
      new Interpreter<never>({
        builtins: createBuiltins(),
        globals: (ctx) => hostGlobals(ctx, globals),
        effects: (ctx) => hostGlobals(ctx, Object.fromEntries(effects)) as any,
      })
    const tool = Host.fn(() => 1)
    const plain = hostsId(make({}) as any)
    expect(hostsId(make({ __effect_tool: tool }) as any)).not.toBe(plain)
    expect(hostsId(make({ "@__effect_x": tool }) as any)).not.toBe(plain)
    expect(hostsId(make({}, [["Log.write", Host.fn(() => 2)]]) as any)).toBe(plain)
  })

  it("R12. URL and searchParams clone as one pair whichever is reached first", async () => {
    const val = await runTS(`
      const Branch = Effect.op("Branch")
      return Effect.handle(() => {
        // Only the pair is a local, with searchParams ahead of its URL, so the clone reaches searchParams first.
        const pair = (() => {
          const u = new URL("https://effscript.dev/p?a=1")
          return [u.searchParams, u] as const
        })()
        const side = Effect.perform(Branch, null)
        pair[0].set("a", side)
        return pair[1].toString()
      }, {
        [Branch](_a: unknown, k: any) {
          return [k.resume("LEFT"), k.resume("RIGHT")]
        },
      })
    `)
    expect(val).toEqual(["https://effscript.dev/p?a=LEFT", "https://effscript.dev/p?a=RIGHT"])
  })

  it("R14. defineEffect pads defaulted spec parameters so k never shifts into one", async () => {
    const val = await runTS(`
      const Ops = defineEffect("Ops", {
        sum: (a = 1, b = 2) => returns<number>(),
        headTail: (head = 0, ...tail: number[]) => returns<number>(),
      })
      const h = Effect.handler(Ops, {
        sum(a: number = 10, b: number = 20, k: any) {
          return k.resume(a + b)
        },
        headTail(head: number = 7, ...rest: any[]) {
          const k = rest.pop()
          return k.resume(head * 100 + rest.length)
        },
      })
      return Handlers.use(h).run(() => [Ops.sum(), Ops.sum(5), Ops.sum(5, 6), Ops.headTail(), Ops.headTail(1, 2, 3)])
    `)
    expect(val).toEqual([30, 25, 11, 700, 102])
  })
})
