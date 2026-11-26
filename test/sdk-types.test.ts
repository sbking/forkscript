import { describe, expect, it } from "bun:test"
import type { Cap, ContinuationGlobal, EffectGlobal, HandlersGlobal } from "../src/sdk.js"
import { defineEffect, returns } from "../src/sdk.js"

// Compile-time type verification for the 100% valid-TypeScript SDK (checked by `tsc --noEmit`).
declare const Effect: EffectGlobal
declare const Handlers: HandlersGlobal
declare const Continuation: ContinuationGlobal

describe("EffScript SDK Type-Level Checks", () => {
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
          return xs.map((x) => k.resume(x))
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

      return { winners, winners2, nested, _embedRes, _level3 }
    }

    expect(typeof _typecheckOnly).toBe("function")
  })
})
