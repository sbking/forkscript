import { describe, expect, it } from "bun:test"
import { Context, Effect } from "effect"
import * as EffectIndex from "../src/effect/index.js"
import * as Index from "../src/index.js"
import { ForkScript, Host, Runtime } from "../src/index.js"

// The guest SDK (`Fx.define`, `Fx.handler`, `Fx.explorePromises`) and the host's `Host.fx`
// seams: what crosses into a host handler, what a run in one refuses, and how the Effect adapter shoots continuations.

const rt = Runtime.make()

const run = async (code: string): Promise<unknown> => {
  const out = await rt.execute(code)
  if (!out.ok) throw new Error(`Program failed (${out.error.kind}): ${out.error.message}`)
  return out.value
}

describe("SDK hardening", () => {
  it("unpacks only an Fx.define operation call's arguments, never a box a program passes to Fx.perform", async () => {
    const value = await run(`
      const Echo = Fx.define("Echo");
      const forged = { $effTuple: true, args: ["x", "y"] };
      const handler = (impl) => Fx.use(Fx.handler(Echo, impl));
      const forgedSeen = handler({ say(a, b, k) { return k.resume([typeof a, a.$effTuple, b === undefined]) } })
        .run(() => Fx.perform("Echo.say", forged));
      const called = handler({ say(a, b, k) { return k.resume([a, b]) } }).run(() => Echo.say("p", "q"));
      const raw = Fx.handle(() => Echo.say("p", "q"), { "Echo.say"(arg, k) { return k.resume([arg.$effTuple, arg.args]) } });
      return { forgedSeen, called, raw, performTuple: typeof Fx._performTuple };`)
    expect(value).toEqual({ forgedSeen: ["object", true, true], called: ["p", "q"], raw: [true, ["p", "q"]], performTuple: "undefined" })
  })

  it("keeps working after a program reassigns Fx's own members", async () => {
    const value = await run(`
      const C = Fx.define("C");
      Fx.handle = () => "hijacked";
      Fx.perform = () => "hijacked";
      Fx.op = () => "hijacked";
      Fx.define = () => "hijacked";
      return Fx.use(Fx.handler(C, { n(k) { return k.resume(7) } })).run(() => C.n());`)
    expect(value).toBe(7)
  })

  it("puts a provided namespace under its key only, never under its name", async () => {
    const value = await run(`
      const DB = Fx.define("DB");
      const Cache = Fx.define("Cache");
      const pipeline = Fx.provide("db", Fx.handler(DB, { get(key, k) { return k.resume("db:" + key) } }))
        .provide("cache", Fx.handler(Cache, { get(key, k) { return k.resume("cache:" + key) } }))
        .use(Fx.handler(DB, { get(key, k) { return k.resume("inner") } }));
      return pipeline.runWith((caps) => [Object.keys(caps).sort(), caps.cache.get("a")]);`)
    expect(value).toEqual([["DB", "cache", "db"], "cache:a"])
  })

  it("explorePromises returns at most maxBranches results in all", async () => {
    const value = await run(`
      const counts = [];
      for (const maxBranches of [1, 2, 3, 5]) {
        const out = Fx.explorePromises(async () => {
          const log = [];
          await Promise.all([1, 2, 3].map(async (n) => { await null; log.push(n) }));
          return log.join("");
        }, { maxBranches, order: "adversarial" });
        counts.push(out.length);
      }
      return counts;`)
    expect(value).toEqual([1, 2, 3, 5])
  })

  it("exposes only Fx and Continuation as guest globals, not the removed Effect, Handlers, defineEffect or returns", async () => {
    expect(
      await run(`return [typeof Fx !== "undefined", typeof Continuation !== "undefined", typeof Effect, typeof Handlers, typeof defineEffect, typeof returns]`),
    ).toEqual([true, true, "undefined", "undefined", "undefined", "undefined"])
  })

  it("exports the same SDK names from the package root and forkscript/effect", () => {
    for (const name of ["ForkScript", "Host", "Runtime", "toBytes", "fromBytes"]) {
      expect(name in Index).toBe(true)
      expect(name in EffectIndex).toBe(true)
    }
    for (const removed of ["defineEffect", "returns"]) {
      expect(removed in Index).toBe(false)
      expect(removed in EffectIndex).toBe(false)
    }
  })
})

describe("Host.fx seams", () => {
  const takeRuntime = (seen: Array<unknown>, options?: { readonly translate?: Runtime.Translate }) =>
    ForkScript.make({
      ...options,
      fx: () => ({
        "Probe.take": Host.fx(async (arg: unknown, k) => {
          seen.push(arg)
          const resumed = await k.resume("ok")
          return resumed.ok ? resumed.value : resumed.error.message
        }),
      }),
    })
  const PROBE = `const Probe = Fx.define("Probe");`

  it("crosses the argument into the host as a copy, reading getters once", async () => {
    const seen: Array<unknown> = []
    const runtime = takeRuntime(seen)
    const out = await runtime.execute(`${PROBE}
      let reads = 0;
      const r = Probe.take({ get x() { reads++; return 42 }, y: [1, 2] });
      return [r, reads];`)
    expect(out.ok && out.value).toEqual(["ok", 1])
    const direct = await runtime.execute(`${PROBE} return Fx.perform("Probe.take", { z: 1 })`)
    expect(direct.ok && direct.value).toBe("ok")
    expect(seen).toEqual([{ x: 42, y: [1, 2] }, { z: 1 }])
  })

  it("refuses an un-awaited promise argument by default and awaits it with translate.promises: 'await'", async () => {
    const seen: Array<unknown> = []
    const refused = await takeRuntime(seen).execute(`${PROBE} return Probe.take(Promise.resolve(3))`)
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.error.message).toContain("un-awaited Promise")
    const awaited = await takeRuntime(seen, { translate: { promises: "await" } }).execute(
      `${PROBE} return Probe.take(Promise.resolve(3))`,
    )
    expect(awaited.ok && awaited.value).toBe("ok")
    expect(seen).toEqual([3])
  })

  it("refuses program.suspend() while a Host.fx handler is running", async () => {
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const runtime = ForkScript.make({
      fx: () => ({
        "Gate.wait": Host.fx(async (_arg: unknown, k) => {
          entered.resolve()
          await gate.promise
          const resumed = await k.resume("done")
          return resumed.ok ? resumed.value : null
        }),
      }),
    })
    const program = runtime.program(`const Gate = Fx.define("Gate"); return Gate.wait()`)
    const running = program.run()
    await entered.promise
    await expect(program.suspend()).rejects.toThrow("can't be suspended while Host.fx Gate.wait is running")
    gate.resolve()
    expect(await running).toMatchObject({ ok: true, value: "done" })
  })

  it("runs an Effect adapter continuation's shot with the resuming fiber's services", async () => {
    class Tag extends Context.Service<Tag, { readonly name: string }>()("Tag") {}
    const runtime = EffectIndex.ForkScript.make({
      fx: () => ({
        "Ask.who": EffectIndex.Host.fx((_arg: unknown, k) =>
          Effect.map(k.resume("r"), (resumed) => (resumed.ok ? resumed.value : null)),
        ),
        "Svc.label": EffectIndex.Host.fn(() => Effect.map(Tag, (t) => t.name)),
      }),
    })
    const out = await Effect.runPromise(
      runtime
        .execute(`
          const Ask = Fx.define("Ask");
          const Svc = Fx.define("Svc");
          return Ask.who() + ":" + Svc.label();`)
        .pipe(Effect.provideService(Tag, { name: "fiber" })) as Effect.Effect<Index.Runtime.Result>,
    )
    expect(out.ok && out.value).toBe("r:fiber")
  })
})
