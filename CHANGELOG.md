# Changelog

## [0.3.0] - 2026-12-23

Effects now work with async code in both VMs. When code performs an effect, everything started inside that `Fx.handle` pauses, and each resume runs its own copy. Performing inside `Promise.all` no longer stops the program. In TypeScript, performing again after an `await` now works too.

Read the upgrade notes first if you save continuations, use effects with async code, or call `k.abort()`. The full rules are in [pending work in a guest handler](docs/reference.md#pending-work-in-a-guest-handler).

### Upgrading from 0.2.0

- **Finish saved work on 0.2.0.** Snapshots and saved continuations from 0.2.0 do not load in this version. Regenerate precompiled Rust modules.
- **Dropping a continuation stops its background work.** If a handler returns without resuming or keeping `k`, tasks started by the handled code stop where they are. Their `finally` blocks do not run. Call `k.abort()` when you need cleanup.
- **Each resume repeats unfinished background work.** If you resume twice, an unfinished task finishes twice. Start work that must happen once outside the handler. A host call already in progress still runs once, and every run gets its result.
- **`k.abort()` runs more cleanup.** Every waiting caller and background task runs its `finally` blocks. During an abort, a `return`, `break` or `continue` in a `finally` no longer lets ordinary code after it run. Use `await k.abort()` if cleanup awaits.
- **Errors from cleanup now reach the `k.abort()` caller.** If a `finally` block throws during an abort, a `catch` further out in the aborted code no longer catches the error. Wrap `k.abort()` in `try`/`catch` if cleanup can throw.
- **Code outside a handler can no longer wait on a promise created inside it if the handled code performs before that promise settles.** The program stops with "waiting on a promise that can never settle". Await the promise in the handled code and return its value.
- **`k.toBytes()` refuses some continuations.** It throws while the continuation is waiting for a host call or holds an unsettled outside promise. This includes work that nobody awaits, which 0.2.0 could save. If the code did await it, the continuation saved by 0.2.0 never finished. Await that work before saving. If the host call is idempotent or durable, you can save the whole program with `program.suspend()` instead.
- **The default maximum value depth is 256**, up from 32. To keep the old limit, set `limits.maxValueDepth` in TypeScript or `Limits::max_value_depth` in Rust to 32.

### Performance

Code without effects runs at about the same speed. Effects cost more in our benchmarks:

- **TypeScript:** most programs that use effects ran 9–30% slower. A tight loop of effects ran 56% slower.
- **Rust:** most programs that use effects were within 9%. Some async calls and aborts with cleanup ran 15–22% slower. `Fx.explorePromisesReport` took about 1.3 times as long with the default order, and up to three times as long with `order: "adversarial"`.

### Fixes in both VMs

- A host call still waiting for promises in its arguments when an effect pauses it now starts and finishes in each run. This applies with `translate: { promises: "await" }`.
- Aborting after an `await` no longer ends the whole program early when a `finally` block throws or awaits. In Rust this could appear as "Uncaught a non-data value".

### Fixes in TypeScript

- Performing an outer handler's effect after an `await` under nested handlers no longer fails with "k.resume is not a function".
- Aborting after an `await` no longer fails with "k.abort is not a function" when a `finally` block throws, awaits or returns.
- An async call that nobody awaits can perform an effect after the handled body has returned.
- Restoring a saved continuation inside an outer handler now gives each of that handler's runs its own objects. The runs used to share them if the inner handler had `isolate: false`.

### Fixes in Rust

- `+=` now reads the local variable before evaluating the right side, even when that expression changes the variable.
- Returning from an async `yield*` now waits one more turn when the iterator has no `return` method.
- `Promise.all`, `allSettled`, `any` and `race` start each item as the iterator yields it, even if the iterator later throws.
- `Promise.race`, `Promise.any` and chains without a fulfillment callback now adopt a value that gained a `then` method after fulfillment. A later result can no longer overtake the winner.
- Performing an effect in an async generator after an `await` no longer fails with "Unhandled effect".
- With isolation on, each run gets its own copy of objects created after an abort. Runs could share them if the abort's cleanup performed an outer handler's effect.
- A function inside a `finally` block keeps its own variables. It could return a wrong result, or stop with "is not a function" or an internal interpreter error.

### PsychoScript integration

- Merged [`02a954549d25e0fe9feaaa66fe1cdd1566300155`](https://github.com/anomalyco/psychoscript/commit/02a954549d25e0fe9feaaa66fe1cdd1566300155) after `0dec2e31`. This includes the Rust 0.10.3 core and the subsequent template-tag diagnostic. ForkScript package names are unchanged. The new `blood/` tree is the unmodified upstream implementation.
- A stray backtick that turns a template into a non-callable tag now points to the following template and explains escaping.
- The TypeScript VM checks host built-in brands, including cross-realm views, and handles more erasable TypeScript syntax. Host effects use the same checks for returned promises and values.
- Rust now maps positions in transformed JavaScript back to the original source. It enforces string and heap limits during built-in and effect operations, locates more limit failures, and fixes string marking during incremental collection. Compiler limits agree with the module decoder.
- Rust preserves labels through class construction, iterators, accessors, sorting, Promise combinators, callbacks and `Array.fromAsync`. Restore checks cover live frames, captured continuations, scheduler queues and copy-on-write images. Invalid portable imports roll back.
- **Persistence formats.** Both VM build IDs changed. Rust modules are now PSBC v5. Rust uses 38 and 39 for plain and deterministic snapshots, or 40 and 41 with labels. Pending shared rejection markers add 4 to each format. Rust guest continuations use payload format 6. TypeScript retains snapshot 5 and compiler 8. Both engines keep their authenticated v2 continuation envelopes.

## [0.2.0] - 2026-12-20

- Rust Promise exploration now preserves active value labels across scheduler choices. Competing tasks and adversarial races no longer trigger an internal interpreter error.

- Rust now reports a shared rejection once if any returned schedule still lacks a handler. A late handler clears only its own copy. Snapshots with pending schedule warnings use formats 12–15.

- Both VMs now track rejected promises within each delimited schedule. Adopting or awaiting a rejection after a fork clears its warning. Discarded reports release their pending promises.
- TypeScript now preserves Promise combinator state when an iterator performs an effect before or between yields or during cleanup. The snapshot build ID changed. Resume earlier snapshots with their original build.

- Replay one path with `Fx.explorePromisesReport(fn, { order, replay: schedule, trace: true })`. Use `Fx.enqueueTask(label, callback)` to explore arrivals at microtask checkpoints. Deterministic outcomes carry a restorable random cursor.
- Promise reports keep rejected schedules alongside fulfilled ones. Read the reason from `value` when `rejected` is true. Both VMs now dispatch reactions for pending losers of `race`, `all` and `any`. Re-record schedules that depended on skipped jobs.
- TypeScript Promise reports now isolate mutable rejection reasons per schedule. Discarding a report releases the returned rejection and its pending promises without an unhandled-rejection warning.
- The TypeScript pending-Promise limit counts reachable copies on allocation and cloning, including promises in retained reports.
- Promise exploration now defaults to FIFO. Pass `order: "adversarial"` for the previous ready-job search. Reports accept `trace: true` to include every dispatch and its available guest source coordinates.
- Added per-run deterministic guest time and seeded `Math.random()`, a TypeScript live-object budget and a Rust builder for the existing collector limit.
- Fixed a TypeScript crash when copying a closure whose captures reach its own suspended async frame. The prelude and VM build IDs changed. Resume existing snapshots on their original build.

## [0.2.0-alpha.1] - 2026-12-15

### PsychoScript v0.20.0 integration

- Integrated upstream `0dec2e31`, including the Rust 0.9.0 core. Future syncs merge a reviewed `upstream/dev` revision as the second parent of the fork tip. ForkScript release numbers remain independent.
- The TypeScript engine now parses erasable TypeScript directly with Acorn and preserves original source positions. It supports persistent experimental sessions with cell suspension, idle saves, restoration and lazy loading. The SDK defaults to TypeScript and the low-level runtime defaults to JavaScript.
- The root package exports the `Result` type so libraries can emit declarations for inferred wrappers around either runtime.
- Transparent Rust round trips keep the original worker handoff deadline. A pending host call can no longer prevent cancellation of a busy loop by repeatedly blocking checkpoints.
- Both engines support all twelve typed arrays. Views of one backing store stay aliased across captures. A suspended `Array.fromAsync` mapper now resumes with a separate result and cursor in each shot, including with `isolate: false`.
- Rust path dependencies move from `rust/crates/forkscript` to `rust/crates/psychoscript`. The crate name remains `forkscript`. The default features are `compiler`, `locale` and `preserve-order`. With no defaults, the crate loads precompiled modules only. The Rust compiler continues to accept JavaScript.
- Typed array callbacks use the internal length. `join` converts object separators before reading elements. In Rust, `ArrayBuffer` and typed array constructors honor object conversions and callable iterables.
- **Rust source compatibility.** Construct `Limits` with `..Limits::default()` to include the new result, step, allocation and name limits. Update exhaustive matches for the new `DiagnosticKind` and `TranslateFunctions` variants. `HostValue` is now non-exhaustive and includes host tokens and labeled values.
- Rust uses compact slots, shapes, inline strings and instructions. The collector bounds incremental work for generator state, dense dictionaries and trail entries. Root scans remain separate.
- **Persistence change.** Rust snapshots now use format 8 for ordinary state and 9 for labeled state. Guest continuations use format 3. TypeScript uses snapshot 5 and compiler 8. Both engines retain separate v2 host and guest envelope domains. Finish old work on its original build and regenerate precompiled modules for the new build.

### Re-anchored on PsychoScript `0.2.1` (`cd8bc92`)

- **TypeScript VM & host API:**
  - **Breaking:** `runtime.compile(code)` now returns `{ ok: true, value: Script }` (or `{ ok: false, error }`), replacing `Compiled` / `result.compiled`. `Script` exposes `script.code` and its shared read-only ESTree AST as `script.ast`; `execute` and `program` accept `string | Script`.
  - Added native browser execution (Node >= 24, Bun >= 1.4, or Chrome/Edge >= 140, Firefox >= 134, Safari >= 18.2; use `ForkScript.make({ typescript: false })` or `Runtime.make()` in browsers where host TypeScript stripping is unavailable).
  - Added built-in set reuse across runs (`Runtime.make({ reuse: false })` to opt out, up to 8 idle sets per runtime), a process-wide 64-entry source compile cache (up to 100,000 characters), and optional `Runtime.make({ engine })` warm-up hints.
  - Added `Host.observe(value, { before, after })` across both Promise and Effect APIs, per-call `idempotent(args)` predicates on async `Host.fn`, `Host.fn(..., { source, properties })`, and `translate: { functions: "mark" }` (`Host.functionMarker`) across host calls (including `Host.fx`) and run results.
  - Added `limits.maxValueDepth` (default 32, max 256, preserved across snapshots), `DataView`, `Buffer` 10,000,000-byte allocation caps, Node-style failure messages with `at async` stack frames and `error.location`, and `Function.prototype.toString`.
- **Rust VM (`forkscript` crate):**
  - Added `wasm32-unknown-unknown` build support, an optional `locale` Cargo feature (`default = ["locale"]`; disable with `default-features = false` to omit ICU4X CLDR tables), and a pluggable `Runtime::locale` / `LocaleProvider` interface.
  - Added single-thread `LiveSession` (`Runtime::live_session`, `LiveSession::enter`, GC-tracked `Root` handles, `HostCtx::local_fn`, and typed thread-local data), zero-copy `HostFunction::direct` / `HostCtx`, and precompiled named modules (`Runtime::compile_module` / `CompiledModule`, surviving `Session::save` and snapshots).
  - Added full always-on TypedArrays and `DataView` with zero-copy sync host borrowing (`HostValue::TypedArray`), async error stacks, ephemeron `WeakMap`/`WeakSet` GC, `Limits::max_source_bytes` (256 KiB default), `Limits::max_value_depth`, `Run::heap_bytes` / `Runtime::measure_heap`, and `Runtime::offload(false)`.
- **ForkScript effects, CoW hardening & portability:**
  - Hardened copy-on-write transactional world fast paths and write barriers on top of the `0.2.1` heap and object representations.
  - **Breaking:** Upgraded guest and host authenticated continuation envelopes to v2 domain separation (`forkscript-continuation-v2` and `forkscript-host-continuation-v2`), rejecting legacy v1 and cross-domain envelopes across both TypeScript and Rust, and added fallible `HostContinuation::try_to_bytes()` in Rust.
  - **Breaking (Rust):** Added the public `Outcome.value_truncated` field in Rust to match TypeScript's `Result.valueTruncated` when `maxOutputBytes` / `max_output_bytes` truncates a return value.
  - Standardized package, crate, environment-variable, and wire-format naming to `forkscript` across the repository and dropped unused upstream `website/`, `gpu/`, and `mobile/` trees.

### Added

- **`runtime.run(fn, input?, options?)`** on both `Runtime` (`forkscript`) and the Effect `Runtime<R>` (`forkscript/effect`): write guest code as an ordinary function in a host file, highlighted and typechecked by your editor, and run its source confined in the VM. The function receives a `GuestContext` (`Fx` and `Continuation`, read lazily, always the VM's own even when a binding or host global shadows one) and a JSON `input`, which travels in a private binding no caller binding or host global can shadow; host closures don't cross into the VM. A function that takes an input requires one at compile time. Native and bound functions, object methods, and classes are rejected with a `TypeError`, and so is an input that isn't JSON (a `Date`, `Map`, class instance, function, BigInt, cycle, ...), with the path to the offending value.
- **`forkscript/globals`**: opt-in ambient types for standalone guest `.ts` files (`/// <reference types="forkscript/globals" />`). They are `declare global` types, which TypeScript applies to every file in the same program, so guest files belong in their own `tsconfig.json`, apart from host files.
- `GuestContext` type exported from `forkscript`, `forkscript/sdk`, and `forkscript/effect`.
- **Typed results:** `Result<T = Json>` and `Outcome<T = Json>` take the value's type, defaulting to `Json` as before. `runtime.run` (Promise and Effect) types its result from the function's return value, as the JSON it becomes (`Jsonify<T>`: `undefined` or a function becomes `null` or makes its property optional, a symbol `{}`, a `Date` a string or `null`, a `Buffer` its `{ type, data }`, a `URLSearchParams` its query string, and so on, matching what a run hands back; an object with methods, which may be a class instance whose getters don't cross, has every property optional). A value `limits.maxOutputBytes` cuts short is a string, marked `valueTruncated: true`, so `Result<T>` never claims it is a `T`.
- **`ForkProgram<T>`**: a program's source string branded with its result type. `runtime.execute(program)` (Promise and Effect) resolves with a `Result<T>`; a plain string or `Script` still gives `Result`. Its brand, `ForkProgramBrand`, exists only in types.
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

Initial alpha release of **ForkScript**, an independent fork of [PsychoScript](https://github.com/anomalyco/psychoscript).

### Highlights

- **Algebraic effects & delimited continuations (100% valid TypeScript):** First-class operations, deep and shallow handlers, and multi-shot continuation methods (`k.resume`, `k.resumeShallow`, `k.throw`, `k.abort`, `k.clone`), with optional TypeScript type stripping (`typescript: true`).
- **Multi-shot transactional worlds & shared state:** Isolated copy-on-write heap/closure worlds per resumed shot (`isolate: true` default) alongside explicit cross-branch shared cells (`Fx.shared`), plus `isolate: false` mode with per-shot async control flow and guard ownership.
- **Resource cleanup & linear/affine guards:** Unwinding active `finally` blocks and closing `for...of` iterators on branch abort, with guard policies (`oneShotOnly`, `allowSerialize`, `onFork`, `onSuspend`, `onAbort`).
- **Async handlers & deterministic concurrency:** Handler environments propagate across `async`/`await`, `.then()`/`.catch()`/`.finally()`, and user-defined thenables; delimited Promise scheduling and exhaustive interleaving exploration (`Fx.runDelimited`, `Fx.explorePromises`).
- **Portable continuations:** Guest (`k.toBytes()` / `Continuation.fromBytes()`) and host (`Host.fx` / `runtime.resumeContinuation`) continuations are authenticated under `continuationKey` and validated atomically before restoring into live VM state.
- **Composable SDK & Effect TS bridge:** Declarative typed effect namespaces, intercept/handler/collector layers, and pipelines exported from `forkscript` and `forkscript/sdk`, plus an optional `forkscript/effect` adapter for Effect `Layer` / fiber-aware `Host.fx`.
- **Pure-Rust embeddable VM at differential parity:** `forkscript` crate (`rust/crates/forkscript`) matching the TypeScript reference oracle across the shared differential conformance suite with zero runtime tax on non-effect JavaScript, plus Rust `Limits::max_heap_bytes`, `Clock::ThreadCpu`, `Limits::slice_ms`, and `Limits::max_value_depth`.
- **Inherited PsychoScript foundation:** Strict confinement (no ambient I/O, no `eval`, no prototype mutation), deterministic snapshots (`toBytes`/`fromBytes`), Promise-based `Runtime.make` host bindings, and the core ECMAScript/Web built-ins (`ArrayBuffer`, `Uint8Array`, `Buffer`, `BigInt`, `Map`/`Set`, `URL`, `RegExp`, `Intl` formatting).
