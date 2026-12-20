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

// --- Effect Namespaces ---

/** A first-class effect operation: `Fx.op(name)`, `Fx.named(name)`, `Fx.Schedule`, or one a namespace makes. */
export type FxOp<Name extends string = string> = {
  readonly name: Name
  readonly key: string
  readonly named: boolean
  toString(): string
}

/**
 * Member names an `Fx.define` namespace keeps for itself and never makes an operation for: its own metadata
 * (`namespace`, `name`, `lexical`), `ops`, `then` (so `await` never takes a namespace for a thenable), the handler
 * clause keys (`return`, `throw`, `*`), `Object.prototype`'s members and `toJSON`.
 */
export type ReservedFxName =
  | "namespace"
  | "name"
  | "lexical"
  | "ops"
  | "then"
  | "return"
  | "throw"
  | "*"
  | "constructor"
  | "toString"
  | "toLocaleString"
  | "valueOf"
  | "hasOwnProperty"
  | "isPrototypeOf"
  | "propertyIsEnumerable"
  | "__proto__"
  | "__defineGetter__"
  | "__defineSetter__"
  | "__lookupGetter__"
  | "__lookupSetter__"
  | "toJSON"

/**
 * What `Fx.define<Shape>` accepts as `Shape`: an object type (a type literal or an interface) whose members are all
 * operations, none of them named with a `ReservedFxName`.
 */
export type FxShape<Shape> = {
  readonly [K in keyof Shape]: K extends ReservedFxName ? never : (...args: any[]) => any
}

/** Carries an `FxNamespace`'s operations in its type. It exists only in types: no namespace has the property. */
export declare const FxShapeBrand: unique symbol

/**
 * A typed effect namespace made by `Fx.define<Shape>(namespace)`, with no runtime spec: `Nav.pick(exits)` performs
 * `Nav.pick` with its arguments, typed by `Shape`. The VM makes each operation the first time it is read, so any name
 * `Shape` declares is there.
 */
export type FxNamespace<Name extends string, Shape> = {
  readonly namespace: Name
  readonly name: Name
  readonly lexical: boolean
  readonly [FxShapeBrand]?: Shape
} & { readonly [K in keyof Shape]: Shape[K] }

/** Structural base for any `FxNamespace`: what a handler can handle. */
export type AnyFxNamespace = {
  readonly namespace: string
  readonly lexical: boolean
}

/** The operations of an `FxNamespace`: what its handlers' clauses are typed by. */
export type FxOperations<E> = E extends FxNamespace<any, infer Shape> ? Shape : never

/** Options for `Fx.define`. */
export type FxDefineOptions = {
  /**
   * Makes the namespace's operations lexical capabilities: only handlers built from this very namespace match them,
   * never a string name or another namespace of the same name.
   */
  readonly lexical?: boolean
}

/**
 * Extracts the capability interface of an `FxNamespace` for capability-injected function parameters
 * (`cap: { llm: Cap<typeof LLM> }`).
 */
export type Cap<E> = E extends FxNamespace<any, infer Shape> ? { readonly [K in keyof Shape]: Shape[K] } : never

/**
 * The capability a namespace layer adds to a pipeline: none when its name is only `string` (`Fx.define<Shape>(name)`
 * names it at run time alone), so it can't hide the capabilities already provided. Name it in the type to provide it
 * by name: `Fx.define<Shape, "Nav">("Nav")`.
 */
type NamespaceCaps<Name extends string, Shape> = string extends Name
  ? {}
  : Record<Name, Cap<FxNamespace<Name, Shape>>>

/** Explicit shared mutable cell excluded from multi-shot transactional world cloning. */
export type SharedCell<T> = {
  value: T
}

/** Linear / affine resource lifecycle guard (`Fx.guard`). */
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
export type InterceptImpl<Spec> = {
  readonly [K in keyof Spec as OperationKey<K>]?: (
    ...args: [...OperationArgs<Spec[K]>, next: (...nextArgs: OperationArgs<Spec[K]>) => OperationResult<Spec[K]>]
  ) => OperationResult<Spec[K]>
}

/** Level 2 full control-flow implementation: receives `(...args, k)` plus optional `return` / `throw` clauses. */
export type HandlerImpl<Spec, In = any, Out = In> = {
  readonly return?: (value: In) => Out
  readonly throw?: (error: unknown) => Out
} & {
  readonly [K in keyof Spec as OperationKey<K>]?: (
    ...args: [...OperationArgs<Spec[K]>, k: Continuation<OperationResult<Spec[K]>, Out>]
  ) => Out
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
export type CollectorImpl<Spec, Ret = never> = {
  readonly return?: (value: any) => Ret
  readonly throw?: (error: unknown) => NoInfer<CollectorAnswer<Ret>>
} & {
  readonly [K in keyof Spec as OperationKey<K>]?: (
    ...args: [...OperationArgs<Spec[K]>, k: Continuation<OperationResult<Spec[K]>, NoInfer<CollectorAnswer<Ret>>>]
  ) => NoInfer<CollectorAnswer<Ret>>
}

// An operation clause's key, parameters and result. The keys leave out `return` and `throw`, which are clauses of their
// own, so an unannotated `return: (v) => ...` still has its parameter typed. The parameters and result are read by
// these helpers rather than by one conditional type over the whole clause: a clause typed by such a conditional is
// typed before an unannotated `return` clause ahead of it in the same object has given its result type (`Ret`/`Out`)
// to the clauses after it, and a collector's `k` would resume to the default answer instead.
type OperationKey<K> = K extends "return" | "throw" ? never : K
type OperationArgs<Op> = Op extends (...args: infer Args) => any ? Args : never
type OperationResult<Op> = Op extends (...args: any) => infer R ? R : never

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
 * - `E`: the `Fx.define` namespace it handles
 * - `Out`: return-type transform (`IdentityReturn`, `CollectArray`, or fixed output type `Out`)
 */
export type HandlerLayer<E extends AnyFxNamespace = AnyFxNamespace, Out = IdentityReturn> = {
  readonly $effHandler: true
  readonly effect: E
  apply<A>(body: () => A): ApplyTransform<A, Out>
}

/**
 * Sentinel for a result no type can describe: a `Fx.stack(...layers)` over an array whose length (and so whose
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
export type FxPipeline<
  Caps extends Record<string, any> = {},
  Transforms extends ReadonlyArray<unknown> = readonly [],
> = {
  readonly $effPipeline: true
  use<Name extends string, Shape, NextOut>(
    handler: HandlerLayer<FxNamespace<Name, Shape>, NextOut>,
  ): FxPipeline<Overwrite<Caps, NamespaceCaps<Name, Shape>>, readonly [...Transforms, NextOut]>
  use<OtherCaps extends Record<string, any>, OtherTransforms extends ReadonlyArray<unknown>>(
    pipeline: FxPipeline<OtherCaps, OtherTransforms>,
  ): FxPipeline<Overwrite<Caps, OtherCaps>, readonly [...Transforms, ...OtherTransforms]>
  provide<Key extends string, E extends AnyFxNamespace, NextOut>(
    key: Key,
    handler: HandlerLayer<E, NextOut>,
  ): FxPipeline<Overwrite<Caps, Record<Key, Cap<E>>>, readonly [...Transforms, NextOut]>
  concat<OtherCaps extends Record<string, any>, OtherTransforms extends ReadonlyArray<unknown>>(
    other: FxPipeline<OtherCaps, OtherTransforms>,
  ): FxPipeline<Overwrite<Caps, OtherCaps>, readonly [...Transforms, ...OtherTransforms]>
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

/** The capabilities one `Fx.stack` item provides: a pipeline's, or a layer's effect under its name. */
type ItemCaps<Item> =
  Item extends FxPipeline<infer Caps, any>
    ? Caps
    : Item extends HandlerLayer<FxNamespace<infer Name, infer Shape>, any>
      ? NamespaceCaps<Name, Shape>
      : {}

/** The result transforms one `Fx.stack` item adds: a pipeline's, or a layer's one. */
type ItemTransforms<Item> =
  Item extends FxPipeline<any, infer Transforms extends ReadonlyArray<unknown>>
    ? Transforms
    : Item extends HandlerLayer<any, infer Out>
      ? readonly [Out]
      : readonly []

/** The capabilities of `Fx.stack(...items)`, last write wins as at run time. */
export type StackCaps<Items, Acc = {}> = Items extends readonly [infer Head, ...infer Rest]
  ? StackCaps<Rest, Overwrite<Acc, ItemCaps<Head>>>
  : Acc

/**
 * The result transforms of `Fx.stack(...items)`, in order (the first item outermost). A spread array of unknown
 * length keeps the body's type only when every layer it may hold keeps it (`Fx.intercept`, or an identity
 * `Fx.handler`); otherwise the result is `unknown`, never the body's type with the transforms dropped.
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

export type PromiseExplorationOptions = {
  readonly maxBranches?: number
  /** Enqueue order by default. Adversarial mode tries arbitrary ready-job permutations. */
  readonly order?: "fifo" | "adversarial"
}

export type PromiseJobStep = {
  /** Index in the ready queue just before dispatch, including uncontested jobs. */
  readonly jobIndex: number
  /** Label of an external task dispatched after microtasks drained. */
  readonly task?: string
  /** One-based registration site, when the job has guest source. */
  readonly line?: number
  readonly column?: number
}

export type PromiseInterleaving<T> = {
  readonly value: T
  /** Ending cursor for this branch in a deterministic runtime. */
  readonly randomState?: string
  /** Picks at choice points only, including competing external tasks. */
  readonly schedule: ReadonlyArray<number>
  /** Every dispatch, when explorePromisesReport was called with trace: true. */
  readonly steps?: ReadonlyArray<PromiseJobStep>
}

export type PromiseExplorationReport<T> = {
  /** Tracing observed multiple ready jobs drained in FIFO order. */
  readonly fifoContended?: boolean
  /** A rejection carries the thrown reason as its value and does not stop sibling schedules. */
  readonly outcomes: Array<
    | (PromiseInterleaving<T> & { readonly rejected?: false })
    | (PromiseInterleaving<unknown> & { readonly rejected: true })
  >
  readonly truncated: boolean
  readonly exploredBranches: number
  readonly maxBranches: number
}


// --- The Guest `Fx` Global (for `.ts` files authoring guest programs) ---

/**
 * The guest `Fx` global: every algebraic effect tool a program has, in one namespace. Declare typed effects with
 * `Fx.define`, build handlers with `Fx.intercept` / `Fx.handler` / `Fx.collector`, compose and run them with
 * `Fx.use` / `Fx.provide` / `Fx.stack` / `Fx.run`, and reach the raw primitives (`Fx.perform`, `Fx.handle`, ...)
 * underneath.
 */
export type FxGlobal = {
  // Typed effect namespaces.

  /**
   * Declares a typed effect namespace with no runtime spec: `Fx.define<{ pick(exits: Exit[]): Exit }>("Nav")`.
   * `Nav.pick(exits)` performs `Nav.pick`, and `Fx.handler(Nav, { pick: (exits, k) => ... })` types each clause from
   * `Shape`. The VM makes each operation the first time it is read; `{ lexical: true }` makes them capabilities only
   * this namespace's handlers match. Name the namespace in the type (`Fx.define<Shape, "Nav">("Nav")`) for
   * `Fx.runWith` and a pipeline's `runWith` to provide it under that name.
   */
  define<Shape extends FxShape<Shape>, Name extends string = string>(
    namespace: Name,
    options?: FxDefineOptions,
  ): FxNamespace<Name, Shape>

  // Handlers.

  /** Level 1 middleware over a namespace: each clause gets the operation's arguments and `next`. */
  intercept<E extends AnyFxNamespace>(
    fx: E,
    impl: InterceptImpl<FxOperations<E>> | (() => InterceptImpl<FxOperations<E>>),
    options?: HandleOptions,
  ): HandlerLayer<E, IdentityReturn>
  /** Level 2 handler over a namespace: each clause gets the operation's arguments and `k`, plus `return`/`throw`. */
  handler<E extends AnyFxNamespace, Out = IdentityReturn>(
    fx: E,
    impl: HandlerImpl<FxOperations<E>, any, Out> | (() => HandlerImpl<FxOperations<E>, any, Out>),
    options?: HandleOptions,
  ): HandlerLayer<E, Out>
  /**
   * A Level 2 handler for branching/search that collects branch results into `A[]`. Without a `return` clause it
   * installs `return(v) { return [v] }`, so the run's result matches the declared `A[]`.
   */
  collector<E extends AnyFxNamespace, Ret = never>(
    fx: E,
    impl: CollectorImpl<FxOperations<E>, Ret> | (() => CollectorImpl<FxOperations<E>, Ret>),
    options?: HandleOptions,
  ): HandlerLayer<E, CollectorOut<Ret>>

  // Pipelines.

  /** Starts a pipeline with a handler (the outermost) or another pipeline: `Fx.use(a).use(b).run(fn, ...args)`. */
  use<Name extends string, Shape, Out>(
    handler: HandlerLayer<FxNamespace<Name, Shape>, Out>,
  ): FxPipeline<NamespaceCaps<Name, Shape>, readonly [Out]>
  use<Caps extends Record<string, any>, Transforms extends ReadonlyArray<unknown>>(
    pipeline: FxPipeline<Caps, Transforms>,
  ): FxPipeline<Caps, Transforms>
  /** Starts a pipeline whose `runWith` hands the handler's namespace to its function under `key`. */
  provide<Key extends string, E extends AnyFxNamespace, Out>(
    key: Key,
    handler: HandlerLayer<E, Out>,
  ): FxPipeline<Record<Key, Cap<E>>, readonly [Out]>
  /** `Fx.use(a).use(b)...` in one call: the outermost first, keeping each layer's capability and result transform. */
  stack<const Items extends ReadonlyArray<HandlerLayer<any, any> | FxPipeline<any, any>>>(
    ...handlers: Items
  ): FxPipeline<StackCaps<Items>, StackTransforms<Items>>
  /** Runs `fn(...args)` under no handlers: the empty pipeline's `run`. */
  run<Args extends any[], A>(fn: (...args: Args) => A, ...args: Args): A
  /** Runs `fn({}, ...args)` under no handlers: the empty pipeline's `runWith`. */
  runWith<Args extends any[], A>(fn: (cap: {}, ...args: Args) => A, ...args: Args): A

  // Raw operations and handlers.

  /** The wildcard clause key, `"*"`: a clause under it handles every operation no other clause does. */
  readonly wildcard: "*"
  /** The operation a delimited sub-scheduler (`Fx.runDelimited`) performs at each scheduling point. */
  readonly Schedule: FxOp<"Fx.Schedule">
  /** A fresh lexical operation (or a named one, with `{ named: true }`). */
  op<Name extends string>(name: Name, options?: { readonly named?: boolean }): FxOp<Name>
  /** A named operation: any handler with a clause of that name matches it. */
  named<Name extends string>(name: Name): FxOp<Name>
  /** Performs an operation (an `FxOp` or an operation name) with one argument. */
  perform<R = any>(op: FxOp | string, arg?: any): R
  /** Runs `fn` under a deep handler of raw `(arg, k)` clauses, keyed by operation name or `FxOp`. */
  handle<A, Out = A>(fn: () => A, clauses: Record<string, any> | Map<any, any>, options?: HandleOptions): Out
  /** `Fx.handle` with a shallow handler: a resumed continuation runs without it. */
  shallow<A, Out = A>(fn: () => A, clauses: Record<string, any> | Map<any, any>, options?: HandleOptions): Out

  // Worlds, resources and scheduling.

  /** A cell every multi-shot branch shares, outside the transactional world cloning. */
  shared<T>(initialValue: T): SharedCell<T>
  /** A linear / affine resource guard over the continuations captured while it is held. */
  guard(options?: ResourceGuardOptions): ResourceGuard
  /** Capture or restore the deterministic run's random cursor across a branch. */
  randomState(): string | undefined
  restoreRandomState(state: string | undefined): void
  /** Queue a callback for the next microtask checkpoint. Competing tasks fork in either order mode. */
  enqueueTask(label: string, callback: () => void): void
  /** Runs `asyncFn` under a delimited sub-scheduler, performing `Fx.Schedule` at each scheduling point. */
  runDelimited<T>(asyncFn: () => Promise<T>): T
  /** Drain `asyncFn`'s promise jobs in FIFO order, or explore up to `maxBranches` adversarial schedules. */
  explorePromises<T>(
    asyncFn: () => Promise<T>,
    options?: PromiseExplorationOptions,
  ): Array<PromiseInterleaving<T>>
  /** `Fx.explorePromises`, reporting too whether the search finished or was cut off. */
  explorePromisesReport<T>(
    asyncFn: () => Promise<T>,
    options?: PromiseExplorationOptions & { readonly trace?: boolean; readonly replay?: readonly number[] },
  ): PromiseExplorationReport<T>

  // Portable continuations.

  /** A continuation's sealed bytes: `k.toBytes()`. */
  serialize(k: Continuation<any, any>): Uint8Array
  /** A continuation from its sealed bytes: `Continuation.fromBytes(bytes)`. */
  deserialize<Arg = any, Out = any>(bytes: Uint8Array): Continuation<Arg, Out>
}

export type ContinuationGlobal = {
  fromBytes<Arg = any, Out = any>(bytes: Uint8Array): Continuation<Arg, Out>
}

/**
 * The guest built-ins `runtime.run(fn, input)` hands `fn` as its first argument, typed as in a guest program. Destructure
 * what the function needs: `runtime.run(({ Fx }, input) => ...)`. Each is read lazily inside the VM, so a function that
 * touches neither never reaches `Fx`.
 */
export type GuestContext = {
  readonly Fx: FxGlobal
  readonly Continuation: ContinuationGlobal
}

// --- Convenience Host Preset (Promise API, zero `effect` peer dependency!) ---

export const ForkScript = {
  /** Creates a Promise-based ForkScript runtime with erasable TypeScript syntax enabled by default. */
  make: <const G extends Globals = {}, const E extends Globals = {}>(options: Options<G, E> = {}) =>
    Runtime.make({ ...options, typescript: options.typescript ?? true }),
}
