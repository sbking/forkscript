/**
 * Opt-in ambient types for guest programs written as standalone `.ts` files.
 *
 * Inside the ForkScript VM, `defineEffect`, `returns`, `Effect`, `Handlers`, and `Continuation` are built-in globals.
 * A guest file opts into their types with one line:
 *
 * ```ts
 * /// <reference types="forkscript/globals" />
 * ```
 *
 * (or `import type {} from "forkscript/globals"`). Nothing else in the package declares globals.
 *
 * These are `declare global` declarations, and TypeScript applies those to the whole program (every file one
 * `tsconfig.json` compiles), not just to the file that references them. So keep guest files in their own folder with
 * their own `tsconfig.json`, apart from the host's: then a host file that names `Effect` without importing it is still
 * an error. Guest code written inline in a host file needs none of this: `runtime.run((fx, input) => ...)` types the
 * built-ins through `fx`.
 */

import type {
  Cap as SdkCap,
  Continuation as SdkContinuation,
  ContinuationGlobal,
  EffectGlobal,
  HandlersGlobal,
  defineEffect as sdkDefineEffect,
  returns as sdkReturns,
} from "./sdk.js"

declare global {
  /** Declares a typed, callable algebraic effect namespace (a ForkScript guest built-in). */
  const defineEffect: typeof sdkDefineEffect
  /** Declares the result type of an operation inside a `defineEffect` spec: `(city: string) => returns<number>()`. */
  const returns: typeof sdkReturns
  /** The guest `Effect` namespace: `perform`, `handle`, `intercept`, `handler`, `collector`, `shared`, `guard`, ... */
  const Effect: EffectGlobal
  /** Flat handler pipelines: `Handlers.use(a).use(b).run(fn, ...args)`. */
  const Handlers: HandlersGlobal
  /** Restores a guest continuation from `k.toBytes()`: `Continuation.fromBytes(bytes)`. */
  const Continuation: ContinuationGlobal
  /** A first-class, multi-shot, serializable delimited continuation (the `k` a handler receives). */
  type Continuation<Arg = any, Out = any> = SdkContinuation<Arg, Out>
  /** The capability interface of an `EffectDef`, for capability-injected parameters (`cap: { llm: Cap<typeof LLM> }`). */
  type Cap<E> = SdkCap<E>
}

export {}
