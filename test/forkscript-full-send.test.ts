import { describe, expect, it } from "bun:test"
import { Context, Effect as Fx } from "effect"
import { ForkScript, Host } from "../src/index.js"
import { ForkScript as EffectForkScript, Host as EffectHost } from "../src/effect/index.js"

const runTS = async (code: string, options?: Parameters<typeof ForkScript.make>[0]) => {
  const runtime = ForkScript.make(options)
  const result = await runtime.execute(code)
  if (!result.ok) {
    throw new Error(`Program failed (${result.error.kind}): ${result.error.message}`)
  }
  return result.value
}

describe("ForkScript Full-Send: Valid-TS 3-Level SDK + Core Runtime Frontiers", () => {
  it("runs 100% valid TypeScript with defineEffect, 3-level handlers, flat pipelines, and dual ambient/capability styles", async () => {
    const val = await runTS(`
      interface Issue {
        id: string
        title: string
      }
      interface Winner {
        strategy: string
        patch: string
        files: Record<string, string>
      }

      const LLM = defineEffect("LLM", {
        complete: (prompt: string) => returns<string>(),
      })
      const FS = defineEffect("FS", {
        read: (path: string) => returns<string>(),
        write: (path: string, content: string) => returns<void>(),
        snapshot: () => returns<Record<string, string>>(),
      })
      const Search = defineEffect("Search", {
        branch: <T>(options: T[]) => returns<T>(),
        prune: (reason?: string) => returns<never>(),
      })

      // Level 1 middleware: live/mock LLM (no k!)
      const mockLLM = Effect.intercept(LLM, {
        complete(prompt: string) {
          return "llm:" + prompt
        },
      })

      // Level 1 middleware: stateful per-branch copy-on-write overlay FS (no k!)
      const overlayFS = (base: Record<string, string>) =>
        Effect.intercept(FS, () => {
          const files: Record<string, string> = { ...base }
          return {
            read(path: string) {
              return files[path] ?? ""
            },
            write(path: string, content: string) {
              files[path] = content
            },
            snapshot() {
              return { ...files }
            },
          }
        })

      // Level 1 middleware: shared dollar budget delegating via next(prompt)
      const withBudget = (spent: { value: number }, maxDollars: number) =>
        Effect.intercept(LLM, {
          complete(prompt: string, next: (p: string) => string) {
            if (spent.value >= maxDollars) {
              return Search.prune("budget exceeded")
            }
            spent.value = Math.round((spent.value + 0.5) * 100) / 100
            return next(prompt)
          },
        })

      // Level 2 control-flow handler: beam search with k.resume + k.abort + return clause
      const beamSearch = ({ maxBranches }: { maxBranches: number }) =>
        Effect.collector(Search, {
          return(val: Winner) {
            return [val]
          },
          branch(options: any[], k: any) {
            const out: any[] = []
            for (const opt of options.slice(0, maxBranches)) {
              out.push(...k.resume(opt))
            }
            return out
          },
          prune(_reason: string | undefined, k: any) {
            k.abort()
            return []
          },
        })

      // Style A: Ambient effect calls
      function fixBugAmbient(issue: Issue): Winner {
        const strategy = Search.branch(["minimal", "refactor", "rewrite", "ignored-4th"])
        const orig = FS.read("app.ts")
        const patch = LLM.complete(issue.id + ":" + strategy)
        FS.write("app.ts", orig + "+" + patch)
        return { strategy, patch, files: FS.snapshot() }
      }

      // Style B: Capability-injected (tsc-checked, zero async, zero yield*)
      function fixBugCap(cap: { llm: any; fs: any; search: any }, issue: Issue): Winner {
        const strategy = cap.search.branch(["fast", "safe"])
        const patch = cap.llm.complete(issue.title + "/" + strategy)
        cap.fs.write("out.ts", patch)
        return { strategy, patch, files: cap.fs.snapshot() }
      }

      const spent = Effect.shared(0)
      // Notice: beamSearch outside overlayFS => each branch gets its own isolated overlayFS!
      // withBudget inside beamSearch => Search.prune cleanly aborts just the over-budget branch!
      const winners = Handlers
        .use(mockLLM)
        .use(beamSearch({ maxBranches: 3 }))
        .use(overlayFS({ "app.ts": "v0" }))
        .use(withBudget(spent, 1.0)) // allows 2 LLM calls ($0.50 each), prunes 3rd branch!
        .run(fixBugAmbient, { id: "BUG-1", title: "fix" })

      // Reusable preset pipeline with capability injection ('provide' + 'runWith')
      const dryRun = Handlers
        .provide("llm", mockLLM)
        .provide("search", beamSearch({ maxBranches: 2 }))
        .provide("fs", overlayFS({ "out.ts": "" }))

      const capWinners = dryRun.runWith(fixBugCap, { id: "BUG-2", title: "cap" })

      return { winners, spent: spent.value, capWinners }
    `)

    expect(val).toEqual({
      winners: [
        { strategy: "minimal", patch: "llm:BUG-1:minimal", files: { "app.ts": "v0+llm:BUG-1:minimal" } },
        { strategy: "refactor", patch: "llm:BUG-1:refactor", files: { "app.ts": "v0+llm:BUG-1:refactor" } },
      ],
      spent: 1,
      capWinners: [
        { strategy: "fast", patch: "llm:cap/fast", files: { "out.ts": "llm:cap/fast" } },
        { strategy: "safe", patch: "llm:cap/safe", files: { "out.ts": "llm:cap/safe" } },
      ],
    })
  })

  it("unwinds finally blocks (skipping catch) on k.abort() and enforces linear/affine resource guards", async () => {
    const val = await runTS(`
      const Pause = Effect.op("Pause")
      const events: string[] = []

      // 1. k.abort() skips user catch blocks, runs inner + outer finally blocks, and runs guard onAbort!
      const abortOutcome = Effect.handle(() => {
        const g = Effect.guard({
          name: "db-conn",
          onAbort(reason: unknown) {
            events.push("guard:abort:" + String(reason))
          },
        })
        try {
          try {
            events.push("body:before")
            Effect.perform(Pause, "wait")
            events.push("body:unreachable")
          } catch (e) {
            events.push("catch:SHOULD_NOT_RUN:" + String(e))
          } finally {
            events.push("finally:inner")
          }
        } finally {
          events.push("finally:outer")
        }
        g.release()
        return "done"
      }, {
        [Pause](_arg: unknown, k: any) {
          k.abort("timeout")
          let resumeErr = ""
          try {
            k.resume("late")
          } catch (e: any) {
            resumeErr = e.name
          }
          return { aborted: k.aborted, resumeErr }
        },
      })

      // 2. oneShotOnly resource guard blocks 2nd-shot fork AND serialization
      const oneShotResult = Effect.handle(() => {
        const tx = Effect.guard({ name: "linear-tx", oneShotOnly: true })
        const x = Effect.perform(Pause, 1)
        tx.release()
        return x
      }, {
        [Pause](_arg: unknown, k: any) {
          let serializeErr = ""
          try {
            k.toBytes()
          } catch (e: any) {
            serializeErr = e.message
          }
          const first = k.resume("ok-once")
          let forkErr = ""
          try {
            k.resume("forbidden-twice")
          } catch (e: any) {
            forkErr = e.message
          }
          return { first, serializeErr, forkErr }
        },
      })

      // 3. Custom onFork & onSuspend hooks
      const hookLog: string[] = []
      const customHooksResult = Effect.handle(() => {
        const g = Effect.guard({
          name: "custom-res",
          allowSerialize: true,
          onFork(info: { op: string; shot: number }) {
            hookLog.push("fork:" + info.op + "#" + info.shot)
          },
          onSuspend(info: { op: string }) {
            hookLog.push("suspend:" + info.op)
          },
        })
        const v = Effect.perform(Pause, 0)
        g.release()
        return v
      }, {
        [Pause](_arg: unknown, k: any) {
          const bytes = k.toBytes()
          const restored = Continuation.fromBytes(bytes)
          const r1 = k.resume("A")
          const r2 = k.resume("B")
          const r3 = restored.resume("C")
          return [r1, r2, r3]
        },
      })

      return { events, abortOutcome, oneShotResult, hookLog, customHooksResult }
    `)

    expect(val).toEqual({
      events: ["body:before", "finally:inner", "finally:outer", "guard:abort:timeout"],
      abortOutcome: { aborted: true, resumeErr: "TypeError" },
      oneShotResult: {
        first: "ok-once",
        serializeErr: "Resource 'linear-tx' does not allow serialization.",
        forkErr: "Resource 'linear-tx' is one-shot only and cannot be forked across multi-shot resumption.",
      },
      hookLog: ["suspend:Pause", "fork:Pause#2"],
      customHooksResult: ["A", "B", "C"],
    })
  })

  it("automatically detects Promise.all race conditions via Delimited Sub-Schedulers (zero manual Yield effects!)", async () => {
    const val = await runTS(`
      // Ordinary untouched async/await + Promise.all code with a classic lost-update bug!
      const explored = Effect.explorePromises(async () => {
        const account = { balance: 100 }

        async function deposit(delta: number) {
          await Promise.resolve()
          const before = account.balance
          await Promise.resolve()
          account.balance = before + delta
        }

        await Promise.all([deposit(10), deposit(25)])
        return account.balance
      })

      const uniqueBalances = [...new Set(explored.map((r: any) => r.value))].sort((a: number, b: number) => a - b)
      const raceExample = explored.find((r: any) => r.value === 110)
      const serialExample = explored.find((r: any) => r.value === 135)

      return {
        totalInterleavings: explored.length,
        uniqueBalances,
        hasRaceSchedule: Array.isArray(raceExample?.schedule) && raceExample.schedule.length > 0,
        hasSerialSchedule: Array.isArray(serialExample?.schedule) && serialExample.schedule.length > 0,
      }
    `)

    // 2 awaits + 1 Promise.all combinator reaction per deposit => C(6, 3) = 20 exact microtask interleavings!
    expect(val).toEqual({
      totalInterleavings: 20,
      uniqueBalances: [110, 125, 135],
      hasRaceSchedule: true,
      hasSerialSchedule: true,
    })
  })

  it("exposes host-side continuation handles (arg, k) for host branching, durable cross-runtime pause/resume with hot-swapped handlers, and abort", async () => {
    // 1. Host-side multi-shot branching without re-running the prefix!
    let prefixRuns = 0
    const branchRuntime = ForkScript.make({
      globals: () => ({
        markPrefix: Host.fn(() => {
          prefixRuns++
          return "prefix-done"
        }),
      }),
      effects: () => ({
        "Decision.ask": Host.effect(async (question: string, k) => {
          const [yesRes, noRes] = await Promise.all([k.resume({ ok: true }), k.resume({ ok: false })])
          return {
            question,
            used: k.used,
            yes: yesRes.ok ? yesRes.value : null,
            no: noRes.ok ? noRes.value : null,
          }
        }),
      }),
    })

    const branchOut = await branchRuntime.execute(`
      const Decision = defineEffect("Decision", {
        ask: (q: string) => returns<{ ok: boolean }>(),
      })
      const p = markPrefix()
      const answer = Decision.ask("ship it?")
      return p + ":" + (answer.ok ? "SHIPPED" : "HELD")
    `)

    expect(branchOut.ok).toBe(true)
    expect(prefixRuns).toBe(1)
    if (branchOut.ok) {
      expect(branchOut.value).toEqual({
        question: "ship it?",
        used: 2,
        yes: "prefix-done:SHIPPED",
        no: "prefix-done:HELD",
      })
    }

    // 2. Durable pause on Runtime 1 -> save k.toBytes() -> resume days later on Runtime 2 with HOT-SWAPPED LLM comodel!
    let savedBytes: Uint8Array | undefined
    // Continuation bytes are sealed with the runtime's continuation key; the runtime that resumes them shares it.
    const continuationKey = crypto.getRandomValues(new Uint8Array(32))
    const runtimeV1 = ForkScript.make({
      continuationKey,
      effects: () => ({
        "LLM.complete": async (prompt: unknown) => `v1-draft:${String(prompt)}`,
        "Approval.request": Host.effect(async (req: { action: string }, k) => {
          savedBytes = k.toBytes()
          return { status: "awaiting_approval", action: req.action }
        }),
      }),
    })

    const agentCode = `
      const LLM = defineEffect("LLM", {
        complete: (prompt: string) => returns<string>(),
      })
      const Approval = defineEffect("Approval", {
        request: (req: { action: string }) => returns<{ approved: boolean; by: string }>(),
      })

      const draft = LLM.complete("plan")
      const decision = Approval.request({ action: "deploy:" + draft })
      if (!decision.approved) return { status: "cancelled", by: decision.by }
      const summary = LLM.complete("summarize:" + decision.by)
      return { status: "deployed", draft, summary, by: decision.by }
    `

    const paused = await runtimeV1.execute(agentCode)
    expect(paused.ok).toBe(true)
    if (paused.ok) {
      expect(paused.value).toEqual({ status: "awaiting_approval", action: "deploy:v1-draft:plan" })
    }
    expect(savedBytes).toBeInstanceOf(Uint8Array)

    // Days later on a brand-new Runtime V2 with HOT-SWAPPED LLM.complete comodel!
    const runtimeV2 = ForkScript.make({
      continuationKey,
      effects: () => ({
        "LLM.complete": async (prompt: unknown) => `v2-prod:${String(prompt)}`,
      }),
    })

    // A runtime without the key refuses the bytes, and so does any runtime once they are tampered with.
    await expect(ForkScript.make().resumeContinuation(savedBytes!, { approved: true, by: "x" })).rejects.toThrow(
      "authentication failed",
    )
    const tamperedBytes = savedBytes!.slice()
    tamperedBytes[tamperedBytes.length - 2] ^= 1
    await expect(runtimeV2.resumeContinuation(tamperedBytes, { approved: true, by: "x" })).rejects.toThrow(
      "authentication failed",
    )

    const resumedApproved = await runtimeV2.resumeContinuation(savedBytes!, { approved: true, by: "stephen" })
    expect(resumedApproved.ok).toBe(true)
    if (resumedApproved.ok) {
      expect(resumedApproved.value).toEqual({
        status: "deployed",
        draft: "v1-draft:plan",
        summary: "v2-prod:summarize:stephen",
        by: "stephen",
      })
    }

    // Same saved bytes can even be replayed down an alternate branch!
    const resumedDenied = await runtimeV2.resumeContinuation(savedBytes!, { approved: false, by: "policy-bot" })
    expect(resumedDenied.ok).toBe(true)
    if (resumedDenied.ok) {
      expect(resumedDenied.value).toEqual({ status: "cancelled", by: "policy-bot" })
    }

    // 3. Host-driven k.abort() runs guest finally blocks while skipping catch!
    const abortLog: string[] = []
    const abortRuntime = ForkScript.make({
      globals: () => ({
        record: Host.fn(([msg]) => {
          abortLog.push(String(msg))
        }),
      }),
      effects: () => ({
        "Gate.wait": Host.effect(async (_arg, k) => {
          await k.abort("host-cancelled")
          return { aborted: k.aborted }
        }),
      }),
    })

    const abortRes = await abortRuntime.execute(`
      const Gate = defineEffect("Gate", { wait: () => returns<void>() })
      try {
        record("enter")
        Gate.wait()
        record("unreachable")
      } catch (_e) {
        record("catch:SHOULD_NOT_RUN")
      } finally {
        record("finally:cleaned-up")
      }
    `)
    expect(abortRes.ok).toBe(true)
    expect(abortLog).toEqual(["enter", "finally:cleaned-up"])
  })

  it("integrates Host.effect continuations with Effect TS Layers (compile-time service propagation + hot-swapped Layer on resume)", async () => {
    class ModelService extends Context.Service<ModelService, { readonly complete: (p: string) => string }>()(
      "ModelService",
    ) {}
    class ApprovalStore extends Context.Service<ApprovalStore, { readonly save: (bytes: Uint8Array) => string }>()(
      "ApprovalStore",
    ) {}

    const saved = new Map<string, Uint8Array>()

    const fxRuntime = EffectForkScript.make({
      effects: () => ({
        "LLM.complete": EffectHost.fn(([prompt]) => Fx.map(ModelService, (m) => m.complete(String(prompt)))),
        "Approval.request": EffectHost.effect((req: { title: string }, k) =>
          Fx.map(ApprovalStore, (store) => {
            const ticketId = store.save(k.toBytes())
            return { status: "paused", ticketId, title: req.title }
          }),
        ),
      }),
    })

    const guestTs = `
      const LLM = defineEffect("LLM", { complete: (p: string) => returns<string>() })
      const Approval = defineEffect("Approval", { request: (r: { title: string }) => returns<string>() })

      const plan = LLM.complete("draft")
      const approver = Approval.request({ title: plan })
      const finalMsg = LLM.complete("release:" + approver)
      return { plan, approver, finalMsg }
    `

    // Phase 1: run against Draft ModelService + ApprovalStore Layer -> pauses cleanly!
    const paused = await Fx.runPromise(
      fxRuntime.execute(guestTs).pipe(
        Fx.provideService(ModelService, { complete: (p) => `draft-model(${p})` }),
        Fx.provideService(ApprovalStore, {
          save: (bytes) => {
            saved.set("T-42", bytes)
            return "T-42"
          },
        }),
      ),
    )

    expect(paused.ok).toBe(true)
    if (paused.ok) {
      expect(paused.value).toEqual({ status: "paused", ticketId: "T-42", title: "draft-model(draft)" })
    }

    // Phase 2: resume from bytes against a HOT-SWAPPED Prod ModelService Layer!
    const finished = await Fx.runPromise(
      fxRuntime.resumeContinuation(saved.get("T-42")!, "stephen").pipe(
        Fx.provideService(ModelService, { complete: (p) => `prod-model(${p})` }),
        Fx.provideService(ApprovalStore, { save: () => "unused" }),
      ),
    )

    expect(finished.ok).toBe(true)
    if (finished.ok) {
      expect(finished.value).toEqual({
        plan: "draft-model(draft)",
        approver: "stephen",
        finalMsg: "prod-model(release:stephen)",
      })
    }
  })
})
