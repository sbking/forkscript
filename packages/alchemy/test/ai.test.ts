import { expect, test } from "bun:test"
import { CodeModeAsync, CodeModeEffect, CodeModeConvention, Eval } from "@alchemy.run/ai/CodeMode"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect, Schema as S } from "effect"
import { frames } from "../src/ai/frames.js"
import { EvalForkScript, makeForkScriptEvaluator } from "../src/ai/index.js"

function run<A, E>(effect: Effect.Effect<A, E, RuntimeContext | Eval>) {
  return Effect.runPromise(effect.pipe(
    Effect.provide(EvalForkScript),
    Effect.provideService(RuntimeContext, {
      Type: "Test", id: "test", env: {}, get: () => Effect.succeed(undefined), set: (id) => Effect.succeed(id),
    }),
  ))
}

test("real Eval service executes async TypeScript and collects ordered console and text output", () =>
  run(Effect.gen(function* () {
    const evaluator = yield* Eval
    const result = yield* evaluator.run(`
      interface Input { value: number }
      const x: Input = { value: 4 }
      console.log("input", x)
      console.info("info"); console.warn("warn"); console.error("error")
      text([1, 2])
      return await Promise.all([tools.double(x.value), tools.double(3)])
    `, { double: async (n) => Number(n) * 2 })
    expect(result).toEqual({ ok: true, value: [8, 6], output: ['input {"value":4}', "info", "warn", "error", "[1,2]"] })
    expect(yield* evaluator.run("text(1)", {})).toEqual({ ok: true, value: undefined, output: ["1"] })
  })))

test("CodeModeAsync reconstructs declared failure classes and calls a module default export", () =>
  run(Effect.gen(function* () {
    class Denied extends S.TaggedError<Denied>()("Denied", { amount: S.Number }) {}
    const mode = yield* CodeModeConvention
    if (mode.kind !== "shared") throw new Error("Expected CodeModeAsync")
    const convention = yield* mode.convention
    const program = convention.program({ tools: [{
      name: "charge", description: "Charge", parameters: S.Struct({}), failure: Denied,
    }] })
    const wrapped = program.wrap(`export default async () => {
      try { await tools.charge({}) }
      catch (error) { return [error instanceof tools.Denied, error._tag, error.amount] }
    }`)
    const result = yield* mode.evaluator.run(wrapped, {
      charge: async () => { throw new Error(JSON.stringify({ _tag: "Denied", amount: 5 })) },
    })
    expect(result).toEqual({ ok: true, value: [true, "Denied", 5], output: [] })
    const failure = yield* mode.evaluator.run(program.wrap('const x = 1;\nthrow new Error("bad")'), {})
    expect(failure).toMatchObject({ ok: false, message: expect.stringContaining("<program>:2:") })
  }).pipe(Effect.provide(CodeModeAsync))))

test("Eval returns script errors with source frames and enforces timeout, heap and output budgets", () =>
  run(Effect.gen(function* () {
    const evaluator = yield* Eval
    const thrown = yield* evaluator.run('console.log("before")\nthrow new Error("boom")', {})
    expect(thrown).toMatchObject({ ok: false, message: expect.stringContaining("<program>:2:7"), output: ["before"] })
    const syntax = yield* evaluator.run("const a = 1;\nreturn )", {})
    expect(syntax).toMatchObject({ ok: false, message: expect.stringContaining("> 2 | return )") })
    const rejected = yield* evaluator.run("return await tools.fail()", { fail: async () => { throw new Error("tool failed") } })
    expect(rejected).toMatchObject({ ok: false, message: expect.stringContaining("tool failed") })
    const limited = makeForkScriptEvaluator({ timeoutMs: 10 })
    expect(yield* limited.run("while (true) {}", {})).toMatchObject({ ok: false })
    expect(yield* makeForkScriptEvaluator({ limits: { maxLiveObjects: 100 } })
      .run("const xs = []; for (let i=0; i<1000; i++) xs.push({i}); return xs.length", {}))
      .toMatchObject({ ok: false, message: expect.stringContaining("maxLiveObjects") })
    expect(yield* makeForkScriptEvaluator({ limits: { maxOutputBytes: 16 } }).run('return "x".repeat(1000)', {}))
      .toMatchObject({ ok: false, message: expect.stringContaining("maxOutputBytes") })
    expect((yield* Effect.flip(makeForkScriptEvaluator({ timeoutMs: -1 }).run("return 1", {})))._tag).toBe("CodeModeError")
  })))

test("CodeModeEffect reports guest lines for generator and module bodies", () =>
  run(Effect.gen(function* () {
    const mode = yield* CodeModeConvention
    if (mode.kind !== "shared") throw new Error("Expected CodeModeEffect")
    const program = (yield* mode.convention).program({ tools: [] })
    // Exercise the real wrappers without evaluating their bundled runtime,
    // which requires Symbol.for. The VM reports frames in the combined source.
    for (const code of ['const x = 1;\nthrow new Error("bad")', 'const x = 1;\nthrow new Error("bad");\nexport default x']) {
      const wrapped = program.wrap(code)
      const line = wrapped.slice(0, wrapped.indexOf('throw new Error("bad")')).split("\n").length + 7
      const message = "Error: bad\n    at <program>:" + line + ":7"
      expect(frames({ kind: "Error", message }, wrapped, 7)).toBe("Error: bad\n    at <program>:2:7")
    }
  }).pipe(Effect.provide(CodeModeEffect))))
