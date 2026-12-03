# Changelog

## Unreleased

### Added

- **`runtime.run(fn, input?, options?)`** on both `Runtime` (`forkscript`) and the Effect `Runtime<R>` (`forkscript/effect`): write guest code as an ordinary function in a host file, highlighted and typechecked by your editor, and run its source confined in the VM. The function receives a `GuestContext` (`Fx` and `Continuation`, read lazily, always the VM's own even when a binding or host global shadows one) and a JSON `input`, which travels in a private binding no caller binding or host global can shadow; host closures don't cross into the VM. A function that takes an input requires one at compile time. Native and bound functions, object methods, and classes are rejected with a `TypeError`, and so is an input that isn't JSON (a `Date`, `Map`, class instance, function, BigInt, cycle, ...), with the path to the offending value.
- **`forkscript/globals`**: opt-in ambient types for standalone guest `.ts` files (`/// <reference types="forkscript/globals" />`). They are `declare global` types, which TypeScript applies to every file in the same program, so guest files belong in their own `tsconfig.json`, apart from host files.
- `GuestContext` type exported from `forkscript`, `forkscript/sdk`, and `forkscript/effect`.
- **Typed results:** `Result<T = Json>` and `Outcome<T = Json>` take the value's type, defaulting to `Json` as before. `runtime.run` (Promise and Effect) types its result from the function's return value, as the JSON it becomes (`Jsonify<T>`: `undefined` or a function becomes `null` or makes its property optional, a symbol `{}`, a `Date` a string or `null`, a `Buffer` its `{ type, data }`, a `URLSearchParams` its query string, and so on, matching what a run hands back; an object with methods, which may be a class instance whose getters don't cross, has every property optional). A value `limits.maxOutputBytes` cuts short is a string, marked `valueTruncated: true`, so `Result<T>` never claims it is a `T`.
- **`ForkProgram<T>`**: a program's source string branded with its result type. `runtime.execute(program)` (Promise and Effect) resolves with a `Result<T>`; a plain string or `Compiled` still gives `Result`. Its brand, `ForkProgramBrand`, exists only in types.
- **`@forkscript/content-mapper`** (`packages/content-mapper`): a TypeScript 7.1 content mapper for `.fork` guest files. Inside one, the guest built-ins (`Fx`, `Continuation`) are in scope without leaking into host files, a top-level `return` and `await` typecheck, host globals the VM lacks are compile errors at their exact position (a local of the same name still works), and the file's default export is a `ForkProgram<T>` typed by its top-level `return`. Options add typed host globals from a `globalsFile`, allow or forbid globals, and pick a target. Runtime loaders for Bun (`/bun`), Node 24+ (`/node`), and Vite (`/vite`) load a `.fork` import as its source string.
- `*.fork` files are marked `linguist-language=TypeScript` in `.gitattributes`.

### Changed

- **Unified `Fx` API (breaking):** Consolidated the entire guest algebraic-effects surface under the single `Fx` global (alongside `Continuation`): `Fx.define<Shape>(name, options?)`, `Fx.intercept`, `Fx.handler`, `Fx.collector`, `Fx.use`, `Fx.provide`, `Fx.stack`, `Fx.run`, `Fx.runWith`, plus the low-level primitives (`Fx.op`, `Fx.named`, `Fx.perform`, `Fx.handle`, `Fx.shallow`, `Fx.wildcard`, `Fx.Schedule`, `Fx.shared`, `Fx.guard`, `Fx.runDelimited`, `Fx.explorePromises`, `Fx.explorePromisesReport`, `Fx.serialize`, `Fx.deserialize`). Renamed host effect configuration to `Host.fx(...)`, `Runtime.make({ fx })` / `ForkScript.make({ fx })`, and Rust `Runtime::make().fx(..)`. Removed the legacy multi-global surface.
- `Runtime.RunFunction` (Promise and Effect) is now the concrete `runtime.run` signature, generic over the function's return type, rather than `RunFunction<Out, Opts>`.

### Fixed

- TypeScript stripping keeps `import type, { URL } from "url"` (a default import named `type`) as the value import it is, and reads a regular expression right after an `if`, `while`, `for`, or `with` condition (`if (ok) /[{]/.test(s)`) as one, so the statements after it are still found.
- TypeScript stripping (`typescript: true`, the `ForkScript.make()` default) under Node no longer rejects a program's top-level `return`.
- TypeScript stripping under Bun keeps a program's final expression, so its REPL-style result matches plain JavaScript instead of becoming `null`.
- TypeScript stripping under Node no longer fails a program with a top-level `return` that also has value imports (`import { URL } from "url"`) or a braced type-only import (`import { type A } from "./a.js"`): both are now found by the same tokenizer and kept out of the function the stripper wraps the program in.
- Top-level `import type` statements (on one line or several) and `declare` statements above a top-level `return` now strip cleanly under both Bun and Node, found by a tokenizer rather than a line pattern, so text that only looks like one inside a string or template literal is left alone.
- `forkscript/effect`'s `Services<G>` finds a host function's services at any depth up to its cap, and globals nested past the cap make the runtime need `GlobalsNestedTooDeep` instead of silently needing nothing.

## 0.1.0-alpha.1

Initial alpha release of **ForkScript**, an independent fork of [Anomaly](https://anoma.ly)'s [PsychoScript](https://github.com/anomalyco/psychoscript).

### Highlights

- **Algebraic effects & delimited continuations (100% valid TypeScript):** First-class operations, deep and shallow handlers, and multi-shot continuation methods (`k.resume`, `k.resumeShallow`, `k.throw`, `k.abort`, `k.clone`), with optional TypeScript type stripping (`typescript: true`).
- **Multi-shot transactional worlds & shared state:** Isolated copy-on-write heap/closure worlds per resumed shot (`isolate: true` default) alongside explicit cross-branch shared cells (`Fx.shared`), plus `isolate: false` mode with per-shot async control flow and guard ownership.
- **Resource cleanup & linear/affine guards:** Unwinding active `finally` blocks and closing `for...of` iterators on branch abort, with guard policies (`oneShotOnly`, `allowSerialize`, `onFork`, `onSuspend`, `onAbort`).
- **Async handlers & deterministic concurrency:** Handler environments propagate across `async`/`await`, `.then()`/`.catch()`/`.finally()`, and user-defined thenables; delimited Promise scheduling and exhaustive interleaving exploration (`Fx.runDelimited`, `Fx.explorePromises`).
- **Portable continuations:** Guest (`k.toBytes()` / `Continuation.fromBytes()`) and host (`Host.fx` / `runtime.resumeContinuation`) continuations are authenticated under `continuationKey` and validated atomically before restoring into live VM state.
- **Composable SDK & Effect TS bridge:** Declarative typed effect namespaces, intercept/handler/collector layers, and pipelines exported from `forkscript` and `forkscript/sdk`, plus an optional `forkscript/effect` adapter for Effect `Layer` / fiber-aware `Host.fx`.
- **Pure-Rust embeddable VM at differential parity:** `forkscript` crate (`rust/crates/forkscript`) matching the TypeScript reference oracle across the shared differential conformance suite with zero runtime tax on non-effect JavaScript, plus Rust `Limits::max_heap_bytes`, `Clock::ThreadCpu`, `Limits::slice_ms`, and `Limits::max_value_depth`.
- **Inherited PsychoScript foundation:** Strict confinement (no ambient I/O, no `eval`, no prototype mutation), deterministic snapshots (`toBytes`/`fromBytes`), Promise-based `Runtime.make` host bindings, and the core ECMAScript/Web built-ins (`ArrayBuffer`, `Uint8Array`, `Buffer`, `BigInt`, `Map`/`Set`, `URL`, `RegExp`, `Intl` formatting).
