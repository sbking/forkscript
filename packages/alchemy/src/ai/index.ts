import { CodeModeError, Eval, type Evaluation, type Evaluator } from "@alchemy.run/ai/CodeMode"
import { Effect, Layer } from "effect"
import { frames } from "./frames.js"
import { ForkScript, Host, type Runtime } from "forkscript/effect"

export interface EvaluatorOptions {
  readonly timeoutMs?: number
  readonly limits?: Runtime.Limits
}

// Format inside the VM, including objects with guest toJSON methods. Use
// ForkScript's captured console so output is bounded by the VM's byte budget.
const prefix = `const show = value => {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
};
const write = (...values) => console.log(values.map(show).join(" "));
const logger = { log: write, info: write, warn: write, error: write, debug: write };
const value = await (async (tools, console, text) => {
`
const suffix = `
})(tools, logger, value => write(value));
return { value };
`
const lines = prefix.split("\n").length - 1

function rejection(cause: unknown): Error {
  if (cause instanceof Error) return cause
  if (typeof cause === "object" && cause && "_tag" in cause) return new Error(JSON.stringify(cause))
  return new Error(String(cause))
}

export function makeForkScriptEvaluator(options: EvaluatorOptions = {}): Evaluator {
  return {
    run: (script, tools) => Effect.gen(function* () {
      const runtime = yield* Effect.try({
        try: () => ForkScript.make({
          limits: { ...options.limits, timeoutMs: options.timeoutMs ?? options.limits?.timeoutMs ?? 60_000 },
          globals: () => ({
            tools: Object.fromEntries(Object.entries(tools).map(([name, invoke]) => [
              name, Host.fn(([args = {}]) => Effect.tryPromise({ try: () => invoke(args), catch: rejection }), { type: "async" }),
            ])),
          }),
        }),
        catch: (cause) => new CodeModeError({ message: String(cause), cause }),
      })
      const result = yield* runtime.execute(prefix + script + suffix)
      const output = result.logs ?? []
      if (!result.ok) return { ok: false, output, message: frames(result.error, script, lines) } satisfies Evaluation
      if (result.valueTruncated) return { ok: false, output, message: "Program output exceeded maxOutputBytes" } satisfies Evaluation
      const box = result.value
      const value = box !== null && typeof box === "object" && "value" in box ? box.value : undefined
      return { ok: true, value, output } satisfies Evaluation
    }),
  }
}

export const EvalForkScript: Layer.Layer<Eval> = Layer.succeed(Eval, makeForkScriptEvaluator())
