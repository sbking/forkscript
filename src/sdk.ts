/**
 * ForkScript 100% Valid-TypeScript 3-Level Progressive Algebraic Effects SDK.
 *
 * Has ZERO dependency on the optional `effect` peer package (Effect TS presets live in `forkscript/effect`).
 */

import { Runtime, type Options, type Globals } from "./runtime.js"
import type { Json } from "./data.js"

// --- Typed Programs ---

/** Brands a `ForkProgram`'s source with its result type. It exists only in types: there is no such value to import. */
declare const ForkProgramBrand: unique symbol
export type { ForkProgramBrand }

/**
 * A program's source, as a plain string, branded with the JSON type `T` its run gives back. `runtime.execute(program)`
 * then resolves with a `Result<T>`. A `.fork` file imported through `@forkscript/content-mapper` has this type, with `T`
 * worked out from its top-level `return`; for source from anywhere else, assert it: `source as ForkProgram<{ n: number }>`.
 * At run time it is the string itself, so it goes anywhere a program's source does.
 */
export type ForkProgram<T = Json> = string & { readonly [ForkProgramBrand]: T }

/**
 * The JSON a guest value of type `T` becomes when a run hands it to the host, as a type. It follows `JSON.stringify`:
 * `undefined` and functions become `null` on their own or in an array and drop out of an object (a property that may be
 * one of them becomes optional), a value with `toJSON` becomes what that returns (a `Buffer` its `{ type: "Buffer",
 * data }`), a `Date` its ISO string or `null` when it is invalid, a `URLSearchParams` its query string, a `Headers` an
 * object of its entries, a `Map` `{}`, a `Set` an array of its items, and an `Error` its `name` and `message`. The VM
 * writes a symbol (one of its well-known ones) as `{}`. Only an object's own properties cross, so an object type with
 * methods, which may be a class instance whose getters live on its prototype, has every property optional. A `bigint`
 * or binary data can't cross at all (the run fails), so it becomes `never`; `any` and `unknown` become `Json`. A type
 * that is already JSON comes back unchanged. `NaN` and the infinities still type as `number` though they arrive as
 * `null`.
 */
export type Jsonify<T> = unknown extends T ? Json : JsonValue<T>

// What `JSON.stringify` leaves out of an object, and writes as `null` on its own or in an array.
type Omitted = undefined | void | ((...args: never) => unknown) | (abstract new (...args: never) => unknown)

// The run's copy-out writes these as their query string and as an object of their entries, whatever `toJSON` a host's
// types give them (structural, so no DOM types are needed).
type URLSearchParamsLike = { getAll(name: string): Array<string>; sort(): void }
type HeadersLike = { getSetCookie(): Array<string>; forEach(fn: (value: string, key: string) => void): void }

type JsonValue<T> = T extends Json
  ? T
  : T extends Omitted
    ? null
    : T extends symbol
      ? {}
      : T extends Date
        ? string | null
        : T extends URLSearchParamsLike
          ? string
          : T extends HeadersLike
            ? Record<string, string>
            : T extends { toJSON(...args: never): infer J }
              ? Jsonify<J>
              : T extends bigint | ArrayBuffer | ArrayBufferView
                ? never
                : T extends Error
                  ? { name: string; message: string }
                  : T extends ReadonlySet<infer Item>
                    ? Array<Jsonify<Item>>
                    : T extends ReadonlyMap<unknown, unknown>
                      ? {}
                      : T extends ReadonlyArray<unknown>
                        ? { -readonly [K in keyof T]: Jsonify<T[K]> }
                        : JsonObject<T>

// The members of a property's type that drop it out of an object: `undefined`, a function, or a value whose `toJSON`
// gives one of those.
type Dropped<V> = V extends Omitted
  ? V
  : V extends { toJSON(...args: never): infer J }
    ? [Extract<J, Omitted>] extends [never]
      ? never
      : V
    : never

// An object's string-keyed properties, minus those `JSON.stringify` always leaves out. One it may leave out is optional,
// and so is every property of an object with methods (a class instance's getters are on its prototype and don't cross).
type JsonObject<T> = Flatten<
  { -readonly [K in keyof T as KeyKind<T, K> extends "required" ? K : never]: Jsonify<Exclude<T[K], Dropped<T[K]>>> } & {
    -readonly [K in keyof T as KeyKind<T, K> extends "optional" ? K : never]?: Jsonify<Exclude<T[K], Dropped<T[K]>>>
  }
>

type KeyKind<T, K extends keyof T> = K extends symbol
  ? "dropped"
  : 0 extends 1 & T[K]
    ? "required"
    : unknown extends T[K]
      ? "optional"
      : [Exclude<T[K], Dropped<T[K]>>] extends [never]
        ? "dropped"
        : [Dropped<T[K]>] extends [never]
          ? {} extends Pick<T, K>
            ? "optional"
            : HasMethods<T> extends true
              ? "optional"
              : "required"
          : "optional"

type HasMethods<T> = [
  { [K in keyof T]-?: K extends symbol ? never : [T[K]] extends [(...args: never) => unknown] ? K : never }[keyof T],
] extends [never]
  ? false
  : true

type Flatten<T> = { [K in keyof T]: T[K] } & {}

// --- Operation Spec Types ---

/**
 * Declares the return type of an effect operation inside `defineEffect`.
 * Returning `T` directly preserves arbitrary generic operation signatures like `<T>(options: T[]) => returns<T>()`!
 */
export const returns = <T>(): T => undefined as unknown as T

export type EffectReturn<T> = T

export type EffectSpec = Record<string, (...args: any[]) => any>

/** First-class operation token inside `EffectDef.$ops`. */
export type EffectOp<Name extends string = string> = {
  readonly name: Name
  readonly key: string
  readonly named: boolean
  toString(): string
}

/** Structural base for any `EffectDef` without triggering `[x: string]` index signature conflicts. */
export type AnyEffectDef = {
  readonly $name: string
  readonly $ops: Record<string, EffectOp>
}

/** A typed, callable effect capability namespace created by `defineEffect`. */
export type EffectDef<Name extends string, Spec extends EffectSpec> = {
  readonly $name: Name
  readonly $ops: { readonly [K in keyof Spec & string]: EffectOp<`${Name}.${K}`> }
} & {
  readonly [K in keyof Spec]: Spec[K]
}

/** Extracts the capability interface of an `EffectDef` for capability-injected function parameters (`cap: { llm: Cap<typeof LLM> }`). */
export type Cap<E> = E extends EffectDef<any, infer Spec> ? { readonly [K in keyof Spec]: Spec[K] } : never

/** Explicit shared mutable cell excluded from multi-shot transactional world cloning. */
export type SharedCell<T> = {
  value: T
}

/** Linear / affine resource lifecycle guard (`Effect.guard`). */
export type ResourceGuard = {
  readonly name: string
  readonly released: boolean
  release(): void
}

export type ResourceGuardOptions = {
  readonly name?: string
  readonly oneShotOnly?: boolean
  readonly allowSerialize?: boolean
  readonly onFork?: (info: { readonly op: string; readonly shot: number }) => void
  readonly onSuspend?: (info: { readonly op: string }) => void
  readonly onAbort?: (reason: unknown) => void
}

/** First-class, multi-shot, serializable delimited continuation. */
export type Continuation<Arg = any, Out = any> = {
  readonly op: string
  readonly used: number
  readonly aborted: boolean
  readonly oneShot: boolean
  resume(value: Arg): Out
  resumeShallow(value: Arg): Out
  throw(error: unknown): Out
  abort(reason?: unknown): void
  clone(): Continuation<Arg, Out>
  toBytes(): Uint8Array
}

// --- Level 1 (Intercept) & Level 2 (Control Flow) Handler Types ---

/** Level 1 middleware implementation: receives `(...args, next)` — no `k` needed! */
export type InterceptImpl<Spec extends EffectSpec> = {
  readonly [K in keyof Spec]?: Spec[K] extends (...args: infer Args) => infer R
    ? (...args: [...Args, next: (...nextArgs: Args) => R]) => R
    : never
}

/** Level 2 full control-flow implementation: receives `(...args, k)` plus optional `return` / `throw` clauses. */
export type HandlerImpl<Spec extends EffectSpec, In = any, Out = In> = {
  readonly return?: (value: In) => Out
  readonly throw?: (error: unknown) => Out
} & {
  readonly [K in keyof Spec]?: Spec[K] extends (...args: infer Args) => infer R
    ? (...args: [...Args, k: Continuation<R, Out>]) => Out
    : never
}

/**
 * A collector's implementation: branch clauses (`(...args, k)`) plus optional `return`/`throw`. Without a `return`
 * clause the runtime installs `return(v) { return [v] }`, so branches collect into `A[]`; with one, the pipeline result
 * is what that clause returns (`Ret`), not an array of the body's results.
 *
 * Whatever ends the handled computation is its result: the `return` clause when the body finishes, or an operation or
 * `throw` clause that answers without resuming. So every clause answers with the collector's output type, and `k`
 * resumes to it (`NoInfer`: only the `return` clause decides what `Ret` is).
 */
export type CollectorImpl<Spec extends EffectSpec, Ret = never> = {
  readonly return?: (value: any) => Ret
  readonly throw?: (error: unknown) => NoInfer<CollectorAnswer<Ret>>
} & {
  readonly [K in keyof Spec]?: Spec[K] extends (...args: infer Args) => infer R
    ? (...args: [...Args, k: Continuation<R, NoInfer<CollectorAnswer<Ret>>>]) => NoInfer<CollectorAnswer<Ret>>
    : never
}

/**
 * What a collector's clauses answer with: its `return` clause's output, or (with the default `return(v) { return [v] }`)
 * an array of results whose element type is the body's, which a collector's definition can't name yet.
 */
export type CollectorAnswer<Ret> = [Ret] extends [never] ? ReadonlyArray<Collected> : Ret

/**
 * One result of a default collector's handled body. Its real type is the body's result type, which the collector's
 * definition can't name (the same collector collects a `number` body into `number[]` and a `string` body into
 * `string[]`), so its clauses see it as this opaque stand-in: `k` resumes to an array of them, and a clause answers
 * with what its resumptions gave (spread, concatenated, filtered or flat-mapped) or with nothing (`[]`). An answer the
 * clause made up, such as `["wrong"]`, is not one, so it can't slip into a result typed as the body's `A[]`.
 */
export declare const CollectedBrand: unique symbol
export type Collected = { readonly [CollectedBrand]: true }

/** The result transform of a collector: `CollectArray` with the default return clause, else its return clause's output. */
export type CollectorOut<Ret> = [Ret] extends [never] ? CollectArray : Ret

export type HandleOptions = {
  readonly shallow?: boolean
  readonly oneShot?: boolean
  readonly isolate?: boolean
}

/** Sentinel marking a handler that preserves the wrapped computation's return type `A -> A`. */
export declare const IdentityReturnBrand: unique symbol
export type IdentityReturn = { readonly [IdentityReturnBrand]: true }

/** Sentinel marking a handler that collects branch results into an array `A -> A[]`. */
export declare const CollectArrayBrand: unique symbol
export type CollectArray = { readonly [CollectArrayBrand]: true }

/**
 * A reusable handler layer carrying:
 * - `E`: the `EffectDef` it handles
 * - `Out`: return-type transform (`IdentityReturn`, `CollectArray`, or fixed output type `Out`)
 */
export type HandlerLayer<E extends AnyEffectDef = AnyEffectDef, Out = IdentityReturn> = {
  readonly $effHandler: true
  readonly effect: E
  apply<A>(body: () => A): ApplyTransform<A, Out>
}

/**
 * Sentinel for a result no type can describe: a `Handlers.stack(...layers)` over an array whose length (and so whose
 * transforms) is only known at run time, and which holds a layer that changes the result.
 */
export declare const UnknownResultBrand: unique symbol
export type UnknownResult = { readonly [UnknownResultBrand]: true }

type ApplyTransform<A, T> = T extends UnknownResult
  ? unknown
  : T extends IdentityReturn
    ? A
    : T extends CollectArray
      ? A[]
      : T

/** Applies a stack of transforms from innermost (last element) to outermost (first element). */
type ApplyTransforms<A, Stack extends ReadonlyArray<unknown>> = Stack extends readonly [
  ...infer Outer extends ReadonlyArray<unknown>,
  infer Inner,
]
  ? ApplyTransforms<ApplyTransform<A, Inner>, Outer>
  : A

/** Last-write-wins object merge matching runtime `caps[key] = effect` overwrite semantics. */
type Overwrite<Base, Extra> = Omit<Base, keyof Extra> & Extra

/**
 * Flat, composable handler pipeline tracking BOTH:
 * - `Caps`: exact provided capabilities (last-write-wins, checked at compile time by `runWith`!)
 * - `Transforms`: ordered list of return-type transforms (so two stacked collectors produce `A[][]`, never `CollectArray[]`!)
 */
export type HandlerPipeline<
  Caps extends Record<string, any> = {},
  Transforms extends ReadonlyArray<unknown> = readonly [],
> = {
  readonly $effPipeline: true
  use<Name extends string, Spec extends EffectSpec, NextOut>(
    handler: HandlerLayer<EffectDef<Name, Spec>, NextOut>,
  ): HandlerPipeline<Overwrite<Caps, Record<Name, Cap<EffectDef<Name, Spec>>>>, readonly [...Transforms, NextOut]>
  use<OtherCaps extends Record<string, any>, OtherTransforms extends ReadonlyArray<unknown>>(
    pipeline: HandlerPipeline<OtherCaps, OtherTransforms>,
  ): HandlerPipeline<Overwrite<Caps, OtherCaps>, readonly [...Transforms, ...OtherTransforms]>
  provide<Key extends string, E extends AnyEffectDef, NextOut>(
    key: Key,
    handler: HandlerLayer<E, NextOut>,
  ): HandlerPipeline<Overwrite<Caps, Record<Key, Cap<E>>>, readonly [...Transforms, NextOut]>
  concat<OtherCaps extends Record<string, any>, OtherTransforms extends ReadonlyArray<unknown>>(
    other: HandlerPipeline<OtherCaps, OtherTransforms>,
  ): HandlerPipeline<Overwrite<Caps, OtherCaps>, readonly [...Transforms, ...OtherTransforms]>
  /** Runs an ambient-effect function `(...args) => A` through this handler stack. */
  run<Args extends any[], A>(fn: (...args: Args) => A, ...args: Args): ApplyTransforms<A, Transforms>
  /**
   * Runs a capability-injected function `(cap: RequiredCaps, ...args) => A` through this handler stack.
   * Fails to typecheck in vanilla `tsc` if `Caps` is missing any capability required by `fn`!
   */
  runWith<RequiredCaps extends Record<string, any>, Args extends any[], A>(
    fn: (cap: RequiredCaps, ...args: Args) => A,
    ...args: Caps extends RequiredCaps ? Args : [missingCapabilities: Exclude<keyof RequiredCaps, keyof Caps>]
  ): ApplyTransforms<A, Transforms>
}

/** The capabilities one `Handlers.stack` item provides: a pipeline's, or a layer's effect under its name. */
type ItemCaps<Item> =
  Item extends HandlerPipeline<infer Caps, any>
    ? Caps
    : Item extends HandlerLayer<EffectDef<infer Name, infer Spec>, any>
      ? Record<Name, Cap<EffectDef<Name, Spec>>>
      : {}

/** The result transforms one `Handlers.stack` item adds: a pipeline's, or a layer's one. */
type ItemTransforms<Item> =
  Item extends HandlerPipeline<any, infer Transforms extends ReadonlyArray<unknown>>
    ? Transforms
    : Item extends HandlerLayer<any, infer Out>
      ? readonly [Out]
      : readonly []

/** The capabilities of `Handlers.stack(...items)`, last write wins as at run time. */
export type StackCaps<Items, Acc = {}> = Items extends readonly [infer Head, ...infer Rest]
  ? StackCaps<Rest, Overwrite<Acc, ItemCaps<Head>>>
  : Acc

/**
 * The result transforms of `Handlers.stack(...items)`, in order (the first item outermost). A spread array of unknown
 * length keeps the body's type only when every layer it may hold keeps it (`Effect.intercept`, or an identity
 * `Effect.handler`); otherwise the result is `unknown`, never the body's type with the transforms dropped.
 */
export type StackTransforms<Items> = Items extends readonly [infer Head, ...infer Rest]
  ? readonly [...ItemTransforms<Head>, ...StackTransforms<Rest>]
  : Items extends ReadonlyArray<unknown>
    ? DynamicStackTransforms<Items>
    : readonly []

type DynamicStackTransforms<Items extends ReadonlyArray<unknown>> = [Items[number]] extends [
  HandlerLayer<any, IdentityReturn>,
]
  ? readonly []
  : readonly [UnknownResult]

export type PromiseInterleaving<T> = {
  readonly value: T
  readonly schedule: ReadonlyArray<number>
}

export type PromiseExplorationReport<T> = {
  readonly outcomes: Array<PromiseInterleaving<T>>
  readonly truncated: boolean
  readonly exploredBranches: number
  readonly maxBranches: number
}

// --- Guest Global Declarations (for `.ts` files authoring guest programs) ---

export type EffectGlobal = {
  readonly wildcard: "*"
  readonly Schedule: EffectOp<"Effect.Schedule">
  op<Name extends string>(name: Name, options?: { readonly named?: boolean }): EffectOp<Name>
  named<Name extends string>(name: Name): EffectOp<Name>
  perform<R = any>(op: EffectOp | string, arg?: any): R
  handle<A, Out = A>(
    fn: () => A,
    handlers: Record<string, any> | Map<any, any>,
    options?: HandleOptions,
  ): Out
  shallow<A, Out = A>(
    fn: () => A,
    handlers: Record<string, any> | Map<any, any>,
    options?: HandleOptions,
  ): Out
  intercept<Name extends string, Spec extends EffectSpec>(
    effectDef: EffectDef<Name, Spec>,
    impl: InterceptImpl<Spec> | (() => InterceptImpl<Spec>),
    options?: HandleOptions,
  ): HandlerLayer<EffectDef<Name, Spec>, IdentityReturn>
  handler<Name extends string, Spec extends EffectSpec, Out = IdentityReturn>(
    effectDef: EffectDef<Name, Spec>,
    impl: HandlerImpl<Spec, any, Out> | (() => HandlerImpl<Spec, any, Out>),
    options?: HandleOptions,
  ): HandlerLayer<EffectDef<Name, Spec>, Out>
  /**
   * Typed helper for branching/search handlers that collect branch results into `A[]`.
   * Automatically installs a default `return(v) { return [v] }` clause if omitted so runtime matches the declared `A[]` type.
   */
  collector<Name extends string, Spec extends EffectSpec, Ret = never>(
    effectDef: EffectDef<Name, Spec>,
    impl: CollectorImpl<Spec, Ret> | (() => CollectorImpl<Spec, Ret>),
    options?: HandleOptions,
  ): HandlerLayer<EffectDef<Name, Spec>, CollectorOut<Ret>>
  shared<T>(initialValue: T): SharedCell<T>
  guard(options?: ResourceGuardOptions): ResourceGuard
  runDelimited<T>(asyncFn: () => Promise<T>): T
  explorePromises<T>(
    asyncFn: () => Promise<T>,
    options?: { readonly maxBranches?: number },
  ): Array<PromiseInterleaving<T>>
  explorePromisesReport<T>(
    asyncFn: () => Promise<T>,
    options?: { readonly maxBranches?: number },
  ): PromiseExplorationReport<T>
  serialize(k: Continuation<any, any>): Uint8Array
  deserialize<Arg = any, Out = any>(bytes: Uint8Array): Continuation<Arg, Out>
}

export type HandlersGlobal = {
  use<Name extends string, Spec extends EffectSpec, Out>(
    handler: HandlerLayer<EffectDef<Name, Spec>, Out>,
  ): HandlerPipeline<Record<Name, Cap<EffectDef<Name, Spec>>>, readonly [Out]>
  use<Caps extends Record<string, any>, Transforms extends ReadonlyArray<unknown>>(
    pipeline: HandlerPipeline<Caps, Transforms>,
  ): HandlerPipeline<Caps, Transforms>
  provide<Key extends string, E extends AnyEffectDef, Out>(
    key: Key,
    handler: HandlerLayer<E, Out>,
  ): HandlerPipeline<Record<Key, Cap<E>>, readonly [Out]>
  /** `Handlers.use(a).use(b)...` in one call: the outermost first, keeping each layer's capability and result transform. */
  stack<const Items extends ReadonlyArray<HandlerLayer<any, any> | HandlerPipeline<any, any>>>(
    ...handlers: Items
  ): HandlerPipeline<StackCaps<Items>, StackTransforms<Items>>
  run<Args extends any[], A>(fn: (...args: Args) => A, ...args: Args): A
  runWith<Args extends any[], A>(fn: (cap: {}, ...args: Args) => A, ...args: Args): A
}

export type ContinuationGlobal = {
  fromBytes<Arg = any, Out = any>(bytes: Uint8Array): Continuation<Arg, Out>
}

/**
 * The guest built-ins `runtime.run(fn, input)` hands `fn` as its first argument, typed as in a guest program. Destructure
 * what the function needs: `runtime.run(({ defineEffect, returns, Effect, Handlers }, input) => ...)`. Each is read
 * lazily inside the VM, so a function that touches none of them never reaches `Effect`.
 */
export type GuestContext = {
  readonly defineEffect: typeof defineEffect
  readonly returns: typeof returns
  readonly Effect: EffectGlobal
  readonly Handlers: HandlersGlobal
  readonly Continuation: ContinuationGlobal
}

/**
 * Declares a typed, callable algebraic effect namespace (100% valid TypeScript).
 * Inside the ForkScript VM, `defineEffect` is a built-in global backed by pure VM bytecode.
 */
export const defineEffect = <Name extends string, Spec extends EffectSpec>(
  _namespace: Name,
  _spec: Spec,
  _options?: { readonly lexical?: boolean },
): EffectDef<Name, Spec> => {
  throw new Error("defineEffect() is a guest ForkScript built-in; execute this code inside ForkScript.make().")
}

// --- Convenience Host Preset (Promise API, zero `effect` peer dependency!) ---

export const ForkScript = {
  /** Creates a Promise-based ForkScript runtime with TypeScript guest stripping enabled by default. */
  make: <const G extends Globals = {}, const E extends Globals = {}>(options: Options<G, E> = {}) =>
    Runtime.make({ typescript: true, ...options }),
}
