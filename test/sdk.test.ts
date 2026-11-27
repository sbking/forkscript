import { describe, expect, it } from "bun:test"
import { Context, Effect as Fx } from "effect"
import * as EffectIndex from "../src/effect/index.js"
import * as Index from "../src/index.js"
import { ForkScript, Host, Runtime } from "../src/index.js"

// The guest SDK (`defineEffect`, `Effect.handler`, `Handlers`, `Effect.explorePromises`) and the host's `Host.effect`
// seams: what crosses into a host handler, what a run in one refuses, and how the Effect adapter shoots continuations.

const rt = Runtime.make()

const run = async (code: string): Promise<unknown> => {
  const out = await rt.execute(code)
  if (!out.ok) throw new Error(`Program failed (${out.error.kind}): ${out.error.message}`)
  return out.value
}

describe("SDK hardening", () => {
  it("unpacks only a defineEffect call's arguments, never a box a program passes to Effect.perform", async () => {
    const value = await run(`
      const Echo = defineEffect("Echo", { say: (a, b) => returns() });
      const forged = { $effTuple: true, args: ["x", "y"] };
      const handler = (impl) => Handlers.use(Effect.handler(Echo, impl));
      const forgedSeen = handler({ say(a, b, k) { return k.resume([typeof a, a.$effTuple, b === undefined]) } })
        .run(() => Effect.perform(Echo.$ops.say, forged));
      const called = handler({ say(a, b, k) { return k.resume([a, b]) } }).run(() => Echo.say("p", "q"));
      const raw = Effect.handle(() => Echo.say("p", "q"), { [Echo.$ops.say](arg, k) { return k.resume([arg.$effTuple, arg.args]) } });
      return { forgedSeen, called, raw, performTuple: typeof Effect._performTuple };`)
    expect(value).toEqual({ forgedSeen: ["object", true, true], called: ["p", "q"], raw: [true, ["p", "q"]], performTuple: "undefined" })
  })

  it("keeps working after a program reassigns Effect's own members", async () => {
    const value = await run(`
      Effect.handle = () => "hijacked";
      Effect.perform = () => "hijacked";
      Effect.op = () => "hijacked";
      const C = defineEffect("C", { n: () => returns() });
      return Handlers.use(Effect.handler(C, { n(k) { return k.resume(7) } })).run(() => C.n());`)
    expect(value).toBe(7)
  })

  it("puts a provided effect under its key only, even one with no $name", async () => {
    const value = await run(`
      const DB = defineEffect("DB", { get: (key) => returns() });
      const Cache = defineEffect("Cache", { get: (key) => returns() });
      const anonymous = { $ops: Cache.$ops, $arity: Cache.$arity, get: Cache.get };
      const pipeline = Handlers.provide("db", Effect.handler(DB, { get(key, k) { return k.resume("db:" + key) } }))
        .provide("cache", Effect.handler(anonymous, { get(key, k) { return k.resume("cache:" + key) } }))
        .use(Effect.handler(DB, { get(key, k) { return k.resume("inner") } }));
      return pipeline.runWith((caps) => [Object.keys(caps).sort(), caps.cache.get("a")]);`)
    expect(value).toEqual([["DB", "cache", "db"], "cache:a"])
  })

  it("explorePromises returns at most maxBranches results in all", async () => {
    const value = await run(`
      const counts = [];
      for (const maxBranches of [1, 2, 3, 5]) {
        const out = Effect.explorePromises(async () => {
          const log = [];
          await Promise.all([1, 2, 3].map(async (n) => { await null; log.push(n) }));
          return log.join("");
        }, { maxBranches });
        counts.push(out.length);
      }
      return counts;`)
    expect(value).toEqual([1, 2, 3, 5])
  })

  it("returns() is an annotation that evaluates to undefined", async () => {
    expect(await run(`return [returns() === undefined, returns(1, 2) === undefined, returns.name, returns.length]`)).toEqual([
      true,
      true,
      "returns",
      0,
    ])
  })

  it("exports the same SDK names from the package root and forkscript/effect", () => {
    for (const name of ["defineEffect", "returns", "ForkScript", "Host", "Runtime", "toBytes", "fromBytes"]) {
      expect(name in Index).toBe(true)
      expect(name in EffectIndex).toBe(true)
    }
    expect(Index.defineEffect).toBe(EffectIndex.defineEffect)
    expect(Index.returns).toBe(EffectIndex.returns)
  })
})

describe("Host.effect seams", () => {
  const takeRuntime = (seen: Array<unknown>, options?: { readonly translate?: Runtime.Translate }) =>
    ForkScript.make({
      ...options,
      effects: () => ({
        "Probe.take": Host.effect(async (arg: unknown, k) => {
          seen.push(arg)
          const resumed = await k.resume("ok")
          return resumed.ok ? resumed.value : resumed.error.message
        }),
      }),
    })
  const PROBE = `const Probe = defineEffect("Probe", { take: (x) => returns() });`

  it("crosses the argument into the host as a copy, reading getters once", async () => {
    const seen: Array<unknown> = []
    const runtime = takeRuntime(seen)
    const out = await runtime.execute(`${PROBE}
      let reads = 0;
      const r = Probe.take({ get x() { reads++; return 42 }, y: [1, 2] });
      return [r, reads];`)
    expect(out.ok && out.value).toEqual(["ok", 1])
    const direct = await runtime.execute(`${PROBE} return Effect.perform(Probe.$ops.take, { z: 1 })`)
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

  it("refuses program.suspend() while a Host.effect handler is running", async () => {
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const runtime = ForkScript.make({
      effects: () => ({
        "Gate.wait": Host.effect(async (_arg: unknown, k) => {
          entered.resolve()
          await gate.promise
          const resumed = await k.resume("done")
          return resumed.ok ? resumed.value : null
        }),
      }),
    })
    const program = runtime.program(`const Gate = defineEffect("Gate", { wait: () => returns() }); return Gate.wait()`)
    const running = program.run()
    await entered.promise
    await expect(program.suspend()).rejects.toThrow("can't be suspended while Host.effect Gate.wait is running")
    gate.resolve()
    expect(await running).toMatchObject({ ok: true, value: "done" })
  })

  it("runs an Effect adapter continuation's shot with the resuming fiber's services", async () => {
    class Tag extends Context.Service<Tag, { readonly name: string }>()("Tag") {}
    const runtime = EffectIndex.ForkScript.make({
      effects: () => ({
        "Ask.who": EffectIndex.Host.effect((_arg: unknown, k) =>
          Fx.map(k.resume("r"), (resumed) => (resumed.ok ? resumed.value : null)),
        ),
        "Svc.name": EffectIndex.Host.fn(() => Fx.map(Tag, (t) => t.name)),
      }),
    })
    const out = await Fx.runPromise(
      runtime
        .execute(`
          const Ask = defineEffect("Ask", { who: () => returns() });
          const Svc = defineEffect("Svc", { name: () => returns() });
          return Ask.who() + ":" + Svc.name();`)
        .pipe(Fx.provideService(Tag, { name: "fiber" })) as Fx.Effect<Index.Runtime.Result>,
    )
    expect(out.ok && out.value).toBe("r:fiber")
  })
})
