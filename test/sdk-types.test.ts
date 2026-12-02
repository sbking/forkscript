import { describe, expect, it } from "bun:test"
import type { Cap, ContinuationGlobal, EffectGlobal, HandlersGlobal } from "../src/sdk.js"
import { defineEffect, returns } from "../src/sdk.js"

// Compile-time type verification for the 100% valid-TypeScript SDK (checked by `tsc --noEmit`).
declare const Effect: EffectGlobal
declare const Handlers: HandlersGlobal
declare const Continuation: ContinuationGlobal

describe("ForkScript SDK Type-Level Checks", () => {
  it("tracks capability injection, missing capability errors, and return-type transformations in tsc", () => {
    const _typecheckOnly = () => {
      const LLM = defineEffect("LLM", {
        complete: (_prompt: string) => returns<string>(),
      })
      const FS = defineEffect("FS", {
        read: (_path: string) => returns<string>(),
        write: (_path: string, _content: string) => returns<void>(),
      })
      const Search = defineEffect("Search", {
        branch: <T>(_options: T[]) => returns<T>(),
        prune: (_reason?: string) => returns<never>(),
      })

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

      const liveLLM = Effect.intercept(LLM, {
        complete(prompt, next) {
          return next(prompt)
        },
      })
      const overlayFS = Effect.intercept(FS, {
        read(path, next) {
          return next(path)
        },
        write(_path, _content, _next) {},
      })
      const beamSearch = Effect.collector(Search, {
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
      const winners: Winner[] = Handlers.provide("llm", liveLLM)
        .provide("fs", overlayFS)
        .provide("search", beamSearch)
        .runWith(fixBug, { title: "race condition" })

      // Reusable preset pipeline
      const dryRun = Handlers.provide("llm", liveLLM).provide("fs", overlayFS)
      const winners2: Winner[] = dryRun.provide("search", beamSearch).runWith(fixBug, { title: "bug" })

      // Missing capability (`search` omitted) MUST fail to typecheck in vanilla tsc!
      // @ts-expect-error missing required capability 'search'
      dryRun.runWith(fixBug, { title: "missing search" })

      // Stacked collectors compose return-type transforms: Winner -> Winner[] -> Winner[][]
      const OuterSearch = defineEffect("OuterSearch", {
        pick: <T>(_xs: T[]) => returns<T>(),
      })
      const outerCollector = Effect.collector(OuterSearch, {
        pick(xs, k) {
          return xs.flatMap((x) => k.resume(x))
        },
      })
      const nested: Winner[][] = Handlers.provide("llm", liveLLM)
        .provide("fs", overlayFS)
        .provide("search", beamSearch)
        .use(outerCollector)
        .runWith(fixBug, { title: "nested" })

      // Repeated provide() is last-write-wins (replacing a capability key with a different effect)
      const AltLLM = defineEffect("AltLLM", {
        embed: (_text: string) => returns<number[]>(),
      })
      const altLLM = Effect.intercept(AltLLM, {
        embed(_t, _next) {
          return [1, 2, 3]
        },
      })
      const replaced = Handlers.provide("llm", liveLLM).provide("llm", altLLM)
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

      const report = Effect.explorePromisesReport(async () => "done", { maxBranches: 1 })
      const values: string[] = report.outcomes.map((outcome) => outcome.value)
      return { winners, winners2, nested, _embedRes, _level3, values }
    }

    expect(typeof _typecheckOnly).toBe("function")
  })

  it("types custom collector return clauses and keeps Handlers.stack() transforms", () => {
    const _typecheckOnly = () => {
      const Pick = defineEffect("Pick", {
        pick: <T>(_xs: T[]) => returns<T>(),
      })
      const Log = defineEffect("Log", {
        write: (_line: string) => returns<void>(),
      })

      // A custom return clause decides the pipeline result: not an array of the body's results. Every clause answers
      // with that type, since a clause that doesn't resume ends the computation; `k` resumes to it too.
      const best = Effect.collector(Pick, {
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
      const scored: { best: number } = Handlers.use(best).runWith((cap: { Pick: Cap<typeof Pick> }) =>
        cap.Pick.pick([1, 5, 3]),
      )
      // @ts-expect-error the custom return clause's output is not an array
      const _notArray: number[] = Handlers.use(best).run(() => 1)
      // A clause answering with an array of resumed answers is not the collector's `{ best: number }` output.
      Effect.collector(Pick, {
        return(v: number) {
          return { best: v }
        },
        // @ts-expect-error the pick clause must answer { best: number }, not an array of them
        pick(xs, k) {
          return xs.map((x) => k.resume(x))
        },
      })
      Effect.collector(Pick, {
        return(v: number) {
          return { best: v }
        },
        // @ts-expect-error the throw clause must answer { best: number } too
        throw(_error: unknown) {
          return "failed"
        },
      })

      // The default return clause still collects into the body's result type.
      const all = Effect.collector(Pick, {
        pick(xs, k) {
          return xs.flatMap((x) => k.resume(x))
        },
      })
      const collected: string[] = Handlers.use(all).run(() => "x")
      // @ts-expect-error a default collector's result is string[], not string
      const _notString: string = Handlers.use(all).run(() => "x")

      // A default collector's clauses answer with what its resumptions gave (here concatenated and filtered) or with
      // nothing; whatever the body's type turns out to be, that is an array of it.
      const kept = Effect.collector(Pick, {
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
      const keptOut: number[] = Handlers.use(kept).run(() => 1)
      // A value the clause made up is not one of the body's results: a numeric body would otherwise be typed number[]
      // while it answers ["wrong"].
      Effect.collector(Pick, {
        // @ts-expect-error a default collector's op clause answers with its resumptions' results, not its own values
        pick(_xs, _k) {
          return ["wrong"]
        },
      })
      Effect.collector(Pick, {
        // @ts-expect-error so does its throw clause
        throw(_error: unknown) {
          return ["wrong"]
        },
      })

      // Handlers.stack keeps each layer's transform (outermost first) and capability.
      const quiet = Effect.intercept(Log, {
        write(_line, _next) {},
      })
      const stacked = Handlers.stack(quiet, all)
      const stackedOut: string[] = stacked.run(() => "y")
      // @ts-expect-error the stack's collector makes the result string[]
      const _stackedWrong: string = stacked.run(() => "y")
      const nestedStack: string[][] = Handlers.stack(all, Handlers.use(quiet).use(all)).run(() => "z")
      const withCaps: string[] = stacked.runWith((cap: { Log: Cap<typeof Log> }) => {
        cap.Log.write("hi")
        return "w"
      })
      // @ts-expect-error the stack provides no 'Missing' capability
      stacked.runWith((cap: { Missing: Cap<typeof Log> }) => String(cap))

      // A spread array of layers has no known length: with a collector possibly among them, the result is unknown.
      const layers: ReadonlyArray<typeof quiet | typeof all> = [quiet, all]
      const dynamic: unknown = Handlers.stack(...layers).run(() => "d")
      // @ts-expect-error the dynamic stack may collect, so its result is not the body's string
      const _dynamicWrong: string = Handlers.stack(...layers).run(() => "d")
      // A tuple prefix still applies exactly, and the dynamic rest widens what follows it.
      // @ts-expect-error the spread rest may hold a collector, so the result is not string[]
      const _prefixWrong: string[] = Handlers.stack(all, ...layers).run(() => "p")
      // Only identity layers (intercepts) in the array: the body's type is kept, whatever the count.
      const quietLayers: ReadonlyArray<typeof quiet> = [quiet, quiet]
      const identity: string = Handlers.stack(...quietLayers).run(() => "q")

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
})
