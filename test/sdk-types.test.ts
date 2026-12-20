import { describe, expect, it } from "bun:test"
import { Context, Effect } from "effect"
import { ForkScript, Host, Runtime } from "../src/effect/index.js"
import type {
  Cap,
  Continuation,
  ContinuationGlobal,
  FxGlobal,
  FxNamespace,
  GuestContext,
  IdentityReturn,
} from "../src/sdk.js"

// Compile-time type verification for the 100% valid-TypeScript SDK (checked by `tsc --noEmit`).
declare const Fx: FxGlobal
declare const Continuation: ContinuationGlobal

/** Exact type equality: `any` equals only `any`, so a leaked `any` fails it. */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const assertType = <_T extends true>(): void => {}

describe("ForkScript SDK Type-Level Checks", () => {
  it("tracks capability injection, missing capability errors, and return-type transformations in tsc", () => {
    const _typecheckOnly = () => {
      const LLM = Fx.define<{ complete(prompt: string): string }>("LLM")
      const FS = Fx.define<{ read(path: string): string; write(path: string, content: string): void }>("FS")
      const Search = Fx.define<{ branch<T>(options: T[]): T; prune(reason?: string): never }>("Search")

      type Issue = { readonly title: string }
      type Winner = { readonly plan: string; readonly choice: string }

      // Capability-injected function (zero async, zero yield*, statically checked by tsc!)
      function fixBug(
        cap: { llm: Cap<typeof LLM>; fs: Cap<typeof FS>; search: Cap<typeof Search> },
        issue: Issue,
      ): Winner {
        const plan: string = cap.llm.complete(`Fix ${issue.title}`)
        const choice: string = cap.search.branch(["a", "b"])
        cap.fs.write("patch.ts", `${plan}:${choice}`)
        return { plan, choice }
      }

      const liveLLM = Fx.intercept(LLM, {
        complete(prompt, next) {
          return next(prompt)
        },
      })
      const overlayFS = Fx.intercept(FS, {
        read(path, next) {
          return next(path)
        },
        write(_path, _content, _next) {},
      })
      const beamSearch = Fx.collector(Search, {
        return(v: any) {
          return [v]
        },
        branch(options, k) {
          return options.flatMap((opt) => k.resume(opt))
        },
        prune(_reason, k) {
          k.abort()
          return []
        },
      })

      // Full pipeline: return type transforms Winner -> Winner[] automatically!
      const winners: Winner[] = Fx.provide("llm", liveLLM)
        .provide("fs", overlayFS)
        .provide("search", beamSearch)
        .runWith(fixBug, { title: "race condition" })

      // Reusable preset pipeline
      const dryRun = Fx.provide("llm", liveLLM).provide("fs", overlayFS)
      const winners2: Winner[] = dryRun.provide("search", beamSearch).runWith(fixBug, { title: "bug" })

      // Missing capability (`search` omitted) MUST fail to typecheck in vanilla tsc!
      // @ts-expect-error missing required capability 'search'
      dryRun.runWith(fixBug, { title: "missing search" })

      // Stacked collectors compose return-type transforms: Winner -> Winner[] -> Winner[][]
      const OuterSearch = Fx.define<{ pick<T>(xs: T[]): T }>("OuterSearch")
      const outerCollector = Fx.collector(OuterSearch, {
        pick(xs, k) {
          return xs.flatMap((x) => k.resume(x))
        },
      })
      const nested: Winner[][] = Fx.provide("llm", liveLLM)
        .provide("fs", overlayFS)
        .provide("search", beamSearch)
        .use(outerCollector)
        .runWith(fixBug, { title: "nested" })

      // Repeated provide() is last-write-wins (replacing a capability key with a different effect)
      const AltLLM = Fx.define<{ embed(text: string): number[] }>("AltLLM")
      const altLLM = Fx.intercept(AltLLM, {
        embed(_t, _next) {
          return [1, 2, 3]
        },
      })
      const replaced = Fx.provide("llm", liveLLM).provide("llm", altLLM)
      const _embedRes: number[] = replaced.runWith((cap: { llm: Cap<typeof AltLLM> }) => cap.llm.embed("hi"))
      // @ts-expect-error 'llm' was replaced by AltLLM, so Cap<typeof LLM> is no longer satisfied
      replaced.runWith((cap: { llm: Cap<typeof LLM> }) => cap.llm.complete("hi"))

      // Level 3 durable continuation API types
      const _level3 = (bytes: Uint8Array) => {
        const k = Continuation.fromBytes<string, number>(bytes)
        const n: number = k.resume("ok")
        k.abort("cancelled")
        return n
      }

      const report = Fx.explorePromisesReport(async () => "done", { maxBranches: 1 })
      const values: string[] = report.outcomes.flatMap((outcome) => outcome.rejected ? [] : [outcome.value])
      return { winners, winners2, nested, _embedRes, _level3, values }
    }

    expect(typeof _typecheckOnly).toBe("function")
  })

  it("types custom collector return clauses and keeps Fx.stack() transforms", () => {
    const _typecheckOnly = () => {
      const Pick = Fx.define<{ pick<T>(xs: T[]): T }, "Pick">("Pick")
      const Log = Fx.define<{ write(line: string): void }, "Log">("Log")

      // A custom return clause decides the pipeline result: not an array of the body's results. Every clause answers
      // with that type, since a clause that doesn't resume ends the computation; `k` resumes to it too.
      const best = Fx.collector(Pick, {
        return(v: number) {
          return { best: v }
        },
        pick(xs, k) {
          const answers = xs.map((x) => k.resume(x))
          return answers.reduce((a, b) => (b.best > a.best ? b : a))
        },
        throw(_error: unknown) {
          return { best: Number.NaN }
        },
      })
      // The body performs the op, so the pick clause's answer is the result.
      const scored: { best: number } = Fx.use(best).runWith((cap: { Pick: Cap<typeof Pick> }) =>
        cap.Pick.pick([1, 5, 3]),
      )
      // @ts-expect-error the custom return clause's output is not an array
      const _notArray: number[] = Fx.use(best).run(() => 1)
      // A clause answering with an array of resumed answers is not the collector's `{ best: number }` output.
      Fx.collector(Pick, {
        return(v: number) {
          return { best: v }
        },
        // @ts-expect-error the pick clause must answer { best: number }, not an array of them
        pick(xs, k) {
          return xs.map((x) => k.resume(x))
        },
      })
      Fx.collector(Pick, {
        return(v: number) {
          return { best: v }
        },
        // @ts-expect-error the throw clause must answer { best: number } too
        throw(_error: unknown) {
          return "failed"
        },
      })

      // The default return clause still collects into the body's result type.
      const all = Fx.collector(Pick, {
        pick(xs, k) {
          return xs.flatMap((x) => k.resume(x))
        },
      })
      const collected: string[] = Fx.use(all).run(() => "x")
      // @ts-expect-error a default collector's result is string[], not string
      const _notString: string = Fx.use(all).run(() => "x")

      // A default collector's clauses answer with what its resumptions gave (here concatenated and filtered) or with
      // nothing; whatever the body's type turns out to be, that is an array of it.
      const kept = Fx.collector(Pick, {
        pick(xs, k) {
          return xs
            .map((x) => k.resume(x))
            .flat()
            .filter((_, i) => i % 2 === 0)
        },
        throw(_error: unknown) {
          return []
        },
      })
      const keptOut: number[] = Fx.use(kept).run(() => 1)
      // A value the clause made up is not one of the body's results: a numeric body would otherwise be typed number[]
      // while it answers ["wrong"].
      Fx.collector(Pick, {
        // @ts-expect-error a default collector's op clause answers with its resumptions' results, not its own values
        pick(_xs, _k) {
          return ["wrong"]
        },
      })
      Fx.collector(Pick, {
        // @ts-expect-error so does its throw clause
        throw(_error: unknown) {
          return ["wrong"]
        },
      })

      // Fx.stack keeps each layer's transform (outermost first) and capability.
      const quiet = Fx.intercept(Log, {
        write(_line, _next) {},
      })
      const stacked = Fx.stack(quiet, all)
      const stackedOut: string[] = stacked.run(() => "y")
      // @ts-expect-error the stack's collector makes the result string[]
      const _stackedWrong: string = stacked.run(() => "y")
      const nestedStack: string[][] = Fx.stack(all, Fx.use(quiet).use(all)).run(() => "z")
      const withCaps: string[] = stacked.runWith((cap: { Log: Cap<typeof Log> }) => {
        cap.Log.write("hi")
        return "w"
      })
      // @ts-expect-error the stack provides no 'Missing' capability
      stacked.runWith((cap: { Missing: Cap<typeof Log> }) => String(cap))

      // A spread array of layers has no known length: with a collector possibly among them, the result is unknown.
      const layers: ReadonlyArray<typeof quiet | typeof all> = [quiet, all]
      const dynamic: unknown = Fx.stack(...layers).run(() => "d")
      // @ts-expect-error the dynamic stack may collect, so its result is not the body's string
      const _dynamicWrong: string = Fx.stack(...layers).run(() => "d")
      // A tuple prefix still applies exactly, and the dynamic rest widens what follows it.
      // @ts-expect-error the spread rest may hold a collector, so the result is not string[]
      const _prefixWrong: string[] = Fx.stack(all, ...layers).run(() => "p")
      // Only identity layers (intercepts) in the array: the body's type is kept, whatever the count.
      const quietLayers: ReadonlyArray<typeof quiet> = [quiet, quiet]
      const identity: string = Fx.stack(...quietLayers).run(() => "q")

      return {
        scored,
        collected,
        stackedOut,
        nestedStack,
        withCaps,
        _notArray,
        _notString,
        keptOut,
        _stackedWrong,
        dynamic,
        _dynamicWrong,
        _prefixWrong,
        identity,
      }
    }

    expect(typeof _typecheckOnly).toBe("function")
  })

  it("types Fx.define namespaces and their handlers without runtime specs", () => {
    const _typecheckOnly = () => {
      type Exit = { readonly id: string; readonly cost: number }
      const Nav = Fx.define<{
        pick(exits: Exit[]): Exit
        step(cell: string, energy: number): void
      }>("Nav")
      assertType<Equals<typeof Nav, FxNamespace<string, { pick(exits: Exit[]): Exit; step(cell: string, energy: number): void }>>>()
      const picked: Exit = Nav.pick([{ id: "a", cost: 1 }])
      Nav.step("B1", 3)
      // @ts-expect-error energy is a number
      Nav.step("B1", "lots")
      // @ts-expect-error Nav declares no jump operation
      Nav.jump()
      const meta: [string, string, boolean] = [Nav.namespace, Nav.name, Nav.lexical]

      // Every clause parameter and k come from the shape, with no any.
      const branchAll = Fx.collector(Nav, {
        return: (result) => [result],
        pick: (exits, k) => {
          assertType<Equals<typeof exits, Exit[]>>()
          assertType<Equals<Parameters<typeof k.resume>, [value: Exit]>>()
          return exits.flatMap((e) => k.resume(e))
        },
        step: (cell, energy, k) => {
          assertType<Equals<[typeof cell, typeof energy], [string, number]>>()
          // @ts-expect-error step's operation returns void, so k resumes with nothing
          k.resume("something")
          return k.resume()
        },
      })
      const budgetCap = Fx.handler(Nav, {
        return: (v) => v,
        step: (_cell, energy, k) => (energy < 40 ? k.abort("cap") : k.resume()),
      })
      const findExit = (): string => Nav.pick([]).id
      const explored = Fx.use(branchAll).use(budgetCap).run(findExit)

      // An identity handler keeps the body's type; its k resumes with the operation's result and answers it.
      const first = Fx.handler(Nav, {
        pick: (exits, k) => {
          assertType<Equals<Parameters<typeof k.resume>, [value: Exit]>>()
          assertType<Equals<typeof k, Continuation<Exit, IdentityReturn>>>()
          return k.resume(exits[0]!)
        },
      })
      const kept: string = Fx.use(first).run(() => Nav.pick([]).id)
      Fx.handler(Nav, {
        // @ts-expect-error pick resumes with an Exit, not a string
        pick: (_exits, k) => k.resume("nope"),
      })
      Fx.handler(Nav, {
        // @ts-expect-error a clause's parameters are the operation's: energy is a number
        step: (_cell, energy: string, k) => k.resume(),
      })

      // An intercept's next performs the same operation, with the same parameters.
      const bumped = Fx.intercept(Nav, {
        step: (cell, energy, next) => {
          assertType<Equals<Parameters<typeof next>, [cell: string, energy: number]>>()
          return next(cell, energy + 1)
        },
      })

      // Interfaces and the lexical option work too; a reserved member name or a non-operation member does not.
      interface DiceOps {
        d20(): number
        d6(): number
      }
      const Dice = Fx.define<DiceOps>("Dice")
      const total: number = Dice.d20() + Dice.d6()
      const Secret = Fx.define<{ read(): string }>("Secret", { lexical: true })
      const secret: string = Fx.use(Fx.intercept(Secret, { read: () => "s" })).run(() => Secret.read())
      const LexicalDice = Fx.define<DiceOps>("LexicalDice", { lexical: true })
      const roll: number = LexicalDice.d6()
      // @ts-expect-error `name` is the namespace's own name, never an operation
      Fx.define<{ name(): string }>("Bad")
      // @ts-expect-error `then` is reserved, so a namespace is never a thenable
      Fx.define<{ then(): void }>("Bad")
      // @ts-expect-error every member of a shape is an operation
      Fx.define<{ count: number }>("Bad")

      // A namespace named in its type provides that capability; an unnamed one provides none, and hides none.
      const Oracle = Fx.define<{ ask(question: string): string }, "Oracle">("Oracle")
      const oracle = Fx.intercept(Oracle, { ask: (q) => q + "!" })
      const answer: string = Fx.use(oracle).runWith((cap: { Oracle: Cap<typeof Oracle> }) => cap.Oracle.ask("?"))
      const stillThere: string = Fx.use(oracle)
        .use(bumped)
        .runWith((cap: { Oracle: Cap<typeof Oracle> }) => cap.Oracle.ask("?"))
      // @ts-expect-error a namespace whose name is only a string provides no capability by name
      Fx.use(bumped).runWith((cap: { Nav: Cap<typeof Nav> }) => cap.Nav.pick([]))
      const provided: Exit = Fx.provide("nav", first).runWith((cap: { nav: Cap<typeof Nav> }) => cap.nav.pick([]))
      const stacked: string[] = Fx.stack(first, Fx.collector(Nav, { pick: (xs, k) => xs.flatMap((x) => k.resume(x)) })).run(
        () => "x",
      )

      // A namespace named in its type keeps that name as a literal; an unannotated return clause is typed and gives
      // its result to the clauses after it.
      const Roller = Fx.define<{ roll(sides: number): number }, "Roller">("Roller")
      const rollerName: "Roller" = Roller.namespace
      const rolled: number = Roller.roll(6)
      const rollerLayer = Fx.handler(Roller, { roll: (sides, k) => k.resume(sides * 2) })
      const rollerAll = Fx.collector(Roller, {
        return: (result) => [result],
        roll: (sides, k) => [...k.resume(sides), ...k.resume(sides + 1)],
      })
      const rolls = Fx.use(rollerAll).run(() => Roller.roll(1))
      const rollerOut: number = Fx.use(rollerLayer).runWith((cap: { Roller: Cap<typeof Roller> }) => cap.Roller.roll(3))
      // A handler handles an Fx.define namespace, never a bare operation name.
      // @ts-expect-error a string is not a namespace
      Fx.handler("Roller", { roll: (sides: number, k: Continuation<number>) => k.resume(sides) })

      // Fx.run and Fx.runWith run under no handlers, with no capabilities.
      const plain: number = Fx.run((a: number, b: number) => a + b, 1, 2)
      const bare: string = Fx.runWith((cap: {}, word: string) => `${Object.keys(cap).length}${word}`, "x")

      // The guest context runtime.run hands its function is exactly Fx and Continuation.
      assertType<Equals<keyof GuestContext, "Fx" | "Continuation">>()
      assertType<Equals<GuestContext["Fx"], FxGlobal>>()
      return {
        picked,
        meta,
        explored,
        kept,
        total,
        secret,
        roll,
        answer,
        stillThere,
        provided,
        stacked,
        rollerName,
        rolled,
        rollerOut,
        rolls,
        plain,
        bare,
      }
    }

    expect(typeof _typecheckOnly).toBe("function")
  })
})

it("keeps a getter's services through eight levels and combines them with host effect requirements", async () => {
  class Settings extends Context.Service<Settings, { readonly value: number }>()("Settings") {}
  class Offset extends Context.Service<Offset, { readonly n: number }>()("Offset") {}
  const read = Host.getter(() => Effect.map(Settings, s => s.value))
  const seven = { a: { b: { c: { d: { e: { f: { g: read } } } } } } }
  const eight = { root: seven }
  const nine = { root: eight }
  assertType<Equals<Runtime.Services<typeof seven>, Settings>>()
  assertType<Equals<Runtime.Services<typeof eight>, Settings>>()
  assertType<Equals<Runtime.Services<typeof nine>, Runtime.GlobalsNestedTooDeep>>()
  const rt = ForkScript.make({
    globals: () => eight,
    fx: () => ({ add: Host.fx((n: number) => Effect.map(Offset, s => n + s.n)) }),
  })
  const run = rt.execute("const n: number = root.a.b.c.d.e.f.g; return Fx.perform('add', n)")
  assertType<Equals<Effect.Services<typeof run>, Settings | Offset>>()
  const partial = Effect.provideService(run, Settings, { value: 40 })
  assertType<Equals<Effect.Services<typeof partial>, Offset>>()
  const missingOffset = () => {
    // @ts-expect-error a getter's service alone cannot discharge the effect handler's requirement
    void Effect.runPromise(partial)
  }
  void missingOffset
  expect(await Effect.runPromise(Effect.provideService(partial, Offset, { n: 2 }))).toMatchObject({ ok: true, value: 42 })
})
