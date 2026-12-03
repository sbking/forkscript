import { describe, expect, it } from "bun:test"
import { ForkScript, Host, Runtime } from "../src/index.js"
import { runProgram } from "./run.js"

// `Fx.define<Shape>(namespace, options?)`: namespaces with no runtime spec, whose operations the VM makes as they are read. The shared TS ↔ Rust corpus
// (`differential-effects-corpus.json`, cases 38-44) covers their behaviour on both VMs; these are the TypeScript VM's
// own seams (TypeScript guests, the console, full snapshots, `Host.fx`), with Rust's in `tests/effects.rs`.

const run = async (code: string, runtime: { execute(code: string): Promise<Runtime.Result> } = Runtime.make()) => {
  const out = await runtime.execute(code)
  if (!out.ok) throw new Error(`Program failed (${out.error.kind}): ${out.error.message}`)
  return out.value
}

describe("Fx.define", () => {
  it("runs the typed guest API as written, in a TypeScript guest", async () => {
    const value = await run(
      `
      type Exit = string
      const Nav = Fx.define<{
        pick(exits: Exit[]): Exit
        step(cell: string, energy: number): void
      }>("Nav")
      const Secret = Fx.define<{ read(): string }>("Secret", { lexical: true })
      const Dice = Fx.define<{ d20(): number; d6(): number }>("Dice")

      const branchAll = Fx.collector(Nav, {
        return: (result) => [result],
        pick: (exits, k) => exits.flatMap((e) => k.resume(e)),
        step: (_cell, _energy, k) => k.resume(),
      })
      const budgetCap = Fx.handler(Nav, {
        return: (v) => v,
        step: (_cell, energy, k) => (energy < 40 ? k.abort("cap") : k.resume()),
      })
      const secrets = Fx.intercept(Secret, { read: () => "s3cret" })
      const dice = Fx.handler(Dice, { d20: (k) => k.resume(20), d6: (k) => k.resume(6) })

      function findExit(): string {
        let energy = 100
        const first: Exit = Nav.pick(["N", "S"])
        energy -= first === "N" ? 30 : 70
        Nav.step(first, energy)
        const second = Nav.pick(["E", "W"])
        Nav.step(second, energy - 10)
        return first + second + ":" + Secret.read() + ":" + (Dice.d20() + Dice.d6())
      }
      return Fx.use(branchAll).use(budgetCap).use(secrets).use(dice).run(findExit)`,
      ForkScript.make(),
    )
    // The S branch is aborted by the budget cap: its handler answers with what k.abort gives.
    expect(value).toEqual(["NE:s3cret:26", "NW:s3cret:26", null])
  })

  it("shows a namespace as FxNamespace(name) and never performs while it is shown", () => {
    const out = runProgram(`
      const Nav = Fx.define("Nav")
      const Lex = Fx.define("Lex", { lexical: true })
      console.log(Nav)
      console.log(Lex)
      const picked = Fx.handler(Nav, { pick: (xs, k) => k.resume(xs[1]) }).apply(() => Nav.pick(["a", "b"]))
      return [picked, Object.getOwnPropertyNames(Nav), String(Lex.lexical)]`)
    expect(out).toMatchObject({
      ok: true,
      value: ["b", ["namespace", "name", "lexical", "pick"], "true"],
      logs: ['FxNamespace("Nav")', 'FxNamespace("Lex")'],
    })
  })

  it("survives full snapshots at every stop, multi-shot branches and lexical capabilities included", () => {
    const code = `
      const Nav = Fx.define("Nav")
      const Lex = Fx.define("Lex", { lexical: true })
      const all = Fx.collector(Nav, { pick: (xs, k) => xs.flatMap((x) => k.resume(x)) })
      const tag = Fx.handler(Lex, { tag: (s, n, k) => k.resume(s + "#" + n) })
      const out = []
      for (let i = 0; i < 3; i++) {
        out.push(Fx.use(all).use(tag).run(() => {
          const seen = { n: i }
          const x = Nav.pick(["a", "b"])
          seen.n += x === "a" ? 10 : 20
          return Lex.tag(x + Nav.pick([1, 2]), seen.n)
        }))
      }
      return out`
    const expected = [0, 1, 2].map((i) => ["a1#" + (i + 10), "a2#" + (i + 10), "b1#" + (i + 20), "b2#" + (i + 20)])
    expect(runProgram(code)).toMatchObject({ ok: true, value: expected })
    expect(runProgram(code, { roundTrip: { every: 1, max: 400 } })).toMatchObject({ ok: true, value: expected })
  })

  it("routes a named namespace op to a Host.fx handler by name, and never a lexical one", async () => {
    const seen: Array<unknown> = []
    const runtime = ForkScript.make({
      fx: () => ({
        "Dice.roll": Host.fx(async (arg: unknown, k) => {
          seen.push(arg)
          const resumed = await k.resume(typeof arg === "number" ? arg * 10 : -1)
          return resumed.ok ? resumed.value : resumed.error.message
        }),
      }),
    })
    const value = await run(
      `
      const Dice = Fx.define<{ roll(sides: number): number }>("Dice")
      const Hidden = Fx.define<{ roll(sides: number): number }>("Dice", { lexical: true })
      let refused = "no"
      try { Hidden.roll(6) } catch (e) { refused = "yes" }
      return [Dice.roll(6), refused]`,
      runtime,
    )
    expect(value).toEqual([60, "yes"])
    expect(seen).toEqual([6])
  })

  it("is the one guest effect global: the legacy names are gone, and a handler needs a namespace", () => {
    const out = runProgram(`
      const legacy = [typeof Effect, typeof Handlers, typeof defineEffect, typeof returns]
      const refused = []
      for (const make of [Fx.intercept, Fx.handler, Fx.collector]) {
        for (const target of ["Nav", { name: "Nav" }, undefined]) {
          try { make(target, {}); refused.push("made") } catch (e) { refused.push(e.constructor.name + ": " + e.message) }
        }
      }
      const Nav = Fx.define("Nav")
      const sum = Fx.run((a, b) => a + b, 1, 2)
      const caps = Fx.runWith((cap, word) => Object.keys(cap).length + word, "x")
      const stacked = Fx.stack(Fx.intercept(Nav, { pick: (xs) => xs[0] })).runWith((cap) => cap.Nav.pick(["p"]))
      return [legacy, refused, sum, caps, stacked, String(Fx.Schedule), Fx.Schedule.name, Fx.wildcard]`)
    const refusal = (name: string) => `TypeError: ${name} expects an Fx.define namespace as its first argument.`
    expect(out).toMatchObject({
      ok: true,
      value: [
        ["undefined", "undefined", "undefined", "undefined"],
        [
          ...Array(3).fill(refusal("Fx.intercept")),
          ...Array(3).fill(refusal("Fx.handler")),
          ...Array(3).fill(refusal("Fx.collector")),
        ],
        3,
        "0x",
        "p",
        "Fx.Schedule",
        "Fx.Schedule",
        "*",
      ],
    })
  })
})
