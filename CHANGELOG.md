# Changelog

## Unreleased

### Added

- **`runtime.run(fn, input?, options?)`** on both `Runtime` (`forkscript`) and the Effect `Runtime<R>` (`forkscript/effect`): write guest code as an ordinary function in a host file, highlighted and typechecked by your editor, and run its source confined in the VM. The function receives a `GuestContext` (`defineEffect`, `returns`, `Effect`, `Handlers`, `Continuation`, read lazily) and a JSON `input`; host closures don't cross into the VM. Native and bound functions, object methods, and classes are rejected with a `TypeError`.
- **`forkscript/globals`**: opt-in ambient types for standalone guest `.ts` files (`/// <reference types="forkscript/globals" />`), so a guest file typechecks with `tsc` while host files that import `Effect` from `effect` are unaffected.
- `GuestContext` type exported from `forkscript`, `forkscript/sdk`, and `forkscript/effect`.

### Fixed

- TypeScript stripping (`typescript: true`, the `ForkScript.make()` default) under Node no longer rejects a program's top-level `return`.
- TypeScript stripping under Bun keeps a program's final expression, so its REPL-style result matches plain JavaScript instead of becoming `null`.
- A type-only import (`import type {} from "..."`) above a top-level `return` now strips cleanly under both Bun and Node.

## 0.1.0-alpha.1

Initial alpha release of **ForkScript**, forked from [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly).

### Highlights

- **Algebraic effects & delimited continuations (100% valid TypeScript):** First-class `Effect.op`, `Effect.named`, `Effect.perform`, `Effect.handle`, `Effect.shallow`, and continuation methods `k.resume`, `k.resumeShallow`, `k.throw`, `k.abort`, and `k.clone`, with optional TypeScript type stripping (`typescript: true`).
- **Multi-shot transactional worlds & shared state:** Isolated copy-on-write heap/closure worlds per resumed shot (`isolate: true` default) alongside explicit cross-branch `Effect.shared` cells, plus `isolate: false` mode with per-shot async control flow and guard ownership.
- **Resource cleanup & linear/affine guards:** `k.abort()` unwinds active `finally` blocks and closes `for...of` iterators while skipping `catch`, and enforces `Effect.guard` policies (`oneShotOnly`, `allowSerialize`, `onFork`, `onSuspend`, `onAbort`).
- **Async handlers & deterministic concurrency:** Handler environments propagate across `async`/`await`, `.then()`/`.catch()`/`.finally()`, and user-defined thenables; `Effect.runDelimited` and `Effect.explorePromises` provide delimited Promise scheduling and exhaustive interleaving exploration.
- **Authenticated portable continuations:** Guest (`k.toBytes()` / `Continuation.fromBytes()`) and host (`Host.effect` / `runtime.resumeContinuation`) continuations are encrypted and authenticated (SHA-256-CTR + HMAC-SHA256 under `continuationKey`), with atomic validation before restoring into live VM state.
- **Progressive 3-level SDK & Effect TS bridge:** `defineEffect` / `returns`, `Effect.intercept`, `Effect.handler`, `Effect.collector`, and `Handlers` pipelines exported from `forkscript` and `forkscript/sdk`, plus an optional `forkscript/effect` adapter for Effect `Layer` / fiber-aware `Host.effect`.
- **Pure-Rust embeddable VM at differential parity:** `forkscript` crate (`rust/crates/forkscript`) matching the TypeScript reference oracle across the shared differential conformance suite with zero runtime tax on non-effect JavaScript, plus Rust `Limits::max_heap_bytes`, `Clock::ThreadCpu`, `Limits::slice_ms`, and `Limits::max_value_depth`.
- **Inherited PsychoScript foundation:** Strict confinement (no ambient I/O, no `eval`, no prototype mutation), deterministic snapshots (`toBytes`/`fromBytes`), Promise-based `Runtime.make` host bindings, and the core ECMAScript/Web built-ins (`ArrayBuffer`, `Uint8Array`, `Buffer`, `BigInt`, `Map`/`Set`, `URL`, `RegExp`, `Intl` formatting).
