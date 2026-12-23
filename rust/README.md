# forkscript (Rust)

`forkscript` is an embeddable, confined JavaScript bytecode VM written in pure Rust (no Node, Bun, or external JS engine at build or run time, with `wasm32-unknown-unknown` support). It is an independent, MIT-licensed fork of [PsychoScript](https://github.com/anomalyco/psychoscript).

**Interactive showcase:** [forkscript.com](https://forkscript.com) · **Root guide:** [github.com/sbking/forkscript](https://github.com/sbking/forkscript)

Upstream PsychoScript already pauses a running script and serializes its stack and heap. On top of that foundation, ForkScript adds algebraic effects with swappable handlers, multi-shot copy-on-write transactional worlds, deterministic `async`/`await` race exploration, and authenticated portable continuations.

The Rust VM is checked against ForkScript's TypeScript VM on a shared differential suite (normal, save/restore and GC stress modes), on top of the language conformance recordings and test262 suite inherited from PsychoScript.

## Install

```toml
[dependencies]
forkscript = "0.2.0"
```

The default features are `compiler`, `locale` and `preserve-order`. For JavaScript source without ICU4X's compiled CLDR tables, keep the compiler and JSON insertion order. You can supply a `LocaleProvider` through `Runtime::locale`.

```toml
[dependencies]
forkscript = { version = "0.2.0", default-features = false, features = ["compiler", "preserve-order"] }
```

Disabling all defaults gives a bytecode-only reader for `CompiledModule::from_bytes` and `LiveSession::start_boot_only`. Generate full or stripped PSBC v5 with the matching compiler build. Regenerate older modules. Hosts that transform source can supply a `PositionMap` via `Runtime::compile_with_positions` or `Runtime::compile_module_with_positions` to preserve written line and column numbers in diagnostics, stack traces and call sites. The Rust compiler accepts JavaScript. Hosts must erase TypeScript before passing it to this crate.

For a path dependency use `rust/crates/psychoscript` in the ForkScript checkout. This matches the upstream source directory at PsychoScript `02a95454` (Rust 0.10.3 plus subsequent fixes). The Cargo package and library name remain `forkscript`.

## Quick Example

A Rust `HostEffect` catches an unhandled `Branch.choose` operation declared with `Fx.define` in guest JavaScript and can resume the captured continuation `k` multiple times. Everything the script ran before `Branch.choose(...)` executes once, while each `k.resume(...)` branch mutates its own isolated copy of `trace`:

```rust
use forkscript::{HostEffect, HostValue, Limits, Runtime};

let runtime = Runtime::make()
    .continuation_key([0x42u8; 32])
    .fx(|_run| [(
        "Branch.choose",
        HostEffect::new(|arg, k, _call| {
            let choices = match arg {
                HostValue::Array(items) => items,
                _ => Vec::new(),
            };
            let mut outcomes = Vec::new();
            for choice in choices.into_iter().flatten() {
                let out = k.resume(choice);
                let value = out.result.map(|v| v.to_host()).unwrap_or(HostValue::Undefined);
                outcomes.push(Some(value));
            }
            Ok(HostValue::Array(outcomes))
        }),
    )])
    .limits(Limits { timeout_ms: Some(5_000), ..Default::default() });

let outcome = runtime.execute(r#"
    const Branch = Fx.define("Branch");
    const trace = ["init"];
    const pick = Branch.choose(["null-check", "rewrite"]);
    trace.push(pick);
    return { pick, trace };
"#);
// outcome.json() -> Ok([
//   { "pick": "null-check", "trace": ["init", "null-check"] },
//   { "pick": "rewrite", "trace": ["init", "rewrite"] },
// ])
```

Inside guest JavaScript, the unified `Fx` API (`Fx.define`, `Fx.intercept`, `Fx.collector`, `Fx.handler`, `Fx.use`, `Fx.provide`, `Fx.stack`, `Fx.run`, `Fx.runWith`, `Fx.shared`, `Fx.guard`, `Fx.explorePromises`, `Fx.explorePromisesReport`) works identically to the TypeScript runtime — see the [root README](../README.md) for guided examples. Promise reports retain rejected schedules and their reasons for replay. Each schedule tracks rejected promises until its jobs finish. Only rejections that remain unhandled produce warnings.

Use `Runtime::make().deterministic(0, 42)` to freeze guest time at the Unix epoch and start each run with seed 42 for `Math.random()`. Resume under the same settings to continue the stream. Snapshots with pending shared rejection markers use formats 34 and 35, or 36 and 37 with labels. Other deterministic snapshots use format 31 (33 with labels) and keep the guest cursor separate from the fallback randomness used for byte generation. `Limits::default().with_max_live_objects(4_000_000)` sets `max_objects` and names `maxLiveObjects` in the limit diagnostic. See [Promise schedules and replay](../docs/reference.md#promise-schedules-and-replay) for FIFO task arrivals, adversarial exploration, direct schedule replay, and branch-local random cursors.

When `Limits::max_output_bytes` cuts a return value short, `Outcome.value_truncated` is set to `true` (matching TypeScript's `Result.valueTruncated`) and `Outcome.result` holds the truncated JSON prefix plus a size note instead of the full value.

### Portable Host Continuations

`HostEffect` handlers receive a `HostContinuation` handle (which implements `Clone`) supporting `.resume(val)`, `.throw(err)`, `.abort(reason)` (plus `_async` variants), and fallible `.try_to_bytes()` (or panicking `.to_bytes()`). Serialization seals the paused execution into authenticated, encrypted bytes keyed by `continuation_key` under the `v2` domain tags (`forkscript-host-continuation-v2` for host envelopes, `forkscript-continuation-v2` for guest envelopes, rejecting legacy v1 envelopes and cross-domain replay). Another `Runtime` sharing the same `continuation_key` and host `globals` can resume it with different `fx` handlers via `Runtime::resume_continuation`, `throw_continuation`, or `abort_continuation` (and their `_async` variants). See the [pause and resume example](../README.md#pause-to-portable-bytes-resume-later-on-another-server) in the root README.

### TypeScript ↔ Rust API Mapping

| TypeScript (`forkscript`) | Rust (`forkscript` crate) |
|---|---|
| `Runtime.make({ globals, fx, continuationKey, modules, limits, translate })` | `Runtime::make().globals(..).fx(..).continuation_key(..).modules(..).limits(..).translate(..)` |
| `Host.fn`, `Host.durableFn`, `Host.fx`, `Host.namespace` | `HostFunction`, `DurableFunction`, `HostEffect`, `Namespace` |
| `Host.fail`, `Host.missing` | `Failure::new`, `Failure::missing` |
| `properties` on `Host.fn` / `Host.durableFn` | `HostFunction::properties`, `DurableFunction::properties` |
| `runtime.execute`, `runtime.program`, `runtime.compile`, `runtime.resume` | `execute`/`execute_async`, `program`, `compile`, `resume`/`resume_bytes` |
| `runtime.resumeContinuation` / `throwContinuation` / `abortContinuation` | `resume_continuation` / `throw_continuation` / `abort_continuation` (+ `_async`) |
| `toBytes`, `fromBytes` | `to_bytes`, `from_bytes` |
| `limits.timeoutMs`, `limits.maxOutputBytes`, `limits.maxValueDepth` | `Limits::timeout_ms`, `Limits::max_output_bytes`, `Limits::max_value_depth` |
| `Result.valueTruncated` | `Outcome.value_truncated` |
| a host tag's `strings.raw` | `Call::raw_strings` |
| `translate: { functions, promises }` | `Translate { functions, promises }` |
| `Host.functionMarker` (`functions: "mark"`) | `HostValue::FunctionMarker`, `Data::FunctionMarker` |
| an `AbortSignal` | dropping the future or the `Program` |

## Rust Capabilities & Embedder APIs

In addition to matching the TypeScript reference's language semantics (including V8-style error stacks with `at async` frames, `Function.prototype.toString`, and ephemeron `WeakMap`/`WeakSet` collection), the Rust crate provides native embedder capabilities:

- **Typed arrays and `DataView` with zero-copy sync borrow:** `ArrayBuffer`, `DataView`, and every standard typed array (`Int8Array`, `Uint8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Int32Array`, `Uint32Array`, `Float16Array`, `Float32Array`, `Float64Array`, `BigInt64Array`, `BigUint64Array`) are always available and initialized lazily on first use. An `ArrayBuffer`, `DataView`, or non-`Uint8Array` typed array crosses as `HostValue::TypedArray(TypedArray)`: synchronous host functions borrow the VM's bytes in place without copying via `with_bytes` / `with_bytes_mut` (empty once the call returns), while async and durable host functions receive a copy. Return `TypedArray::new(TypedKind::F32, bytes)` to hand ownership of a `Vec<u8>` to the VM without copying. Elements are little-endian.
- **Zero-copy `HostCtx` (`HostFunction::direct`):** direct synchronous host functions receive a `HostCtx` and `Val` handles into the VM heap without copying — reading/writing properties (running getters/setters and respecting frozen objects), invoking JS functions, and accessing typed array bytes directly (`bytes` / `bytes_mut`). `Val` handles are lifetime-bound to the call; nothing collects the heap while a direct call runs.
- **Durable `Session` and single-thread `LiveSession`:**
  - `Runtime::session` runs a program returning an object of functions and keeps its heap alive across `Session::call(name, args)` invocations, with full `Session::save` / `Runtime::restore_session` durability across processes of the same build.
  - `Runtime::live_session` creates a `!Send`, non-durable `LiveSession` entered directly from Rust closures via `LiveSession::enter(|ctx| ...)` with zero JS trampoline overhead, GC-tracked pinned `Root` handles (`root`/`get_root`/`unroot`), GC-reclaimed single-thread closures (`HostCtx::local_fn`), and typed thread-local host state (`set_data`/`with_data`/`with_data_mut`).
- **Precompiled named modules:** `Runtime::compile_module(source, name)` compiles a synchronous named module once into an immutable, `Send + Sync` `CompiledModule`, runnable in any `Session` or `LiveSession` (`eval_compiled` / `eval_module`) or inside a `HostCtx`. Functions report per-module `file:line:col` stack frames (and `Call::location`), `Function.prototype.toString` slices each module's source, and loaded modules survive `Session::save` / `Runtime::restore_session` and suspend/resume snapshots.
- **Resource limits & metering:**
  - `Limits::max_heap_bytes` (including CoW trail and before-image accounting; fails with `MemoryLimitExceeded`) and live `Run::heap_bytes` (available with `max_heap_bytes` or `Runtime::measure_heap(true)`, without `gc-stats`).
  - `Limits::clock: Clock::ThreadCpu` for CPU-time `timeout_ms` budgets (plus public `thread_clock` utilities) and `Limits::slice_ms` to cap each stretch between host awaits (`SliceExceeded`).
  - `Limits::max_source_bytes` (default `DEFAULT_MAX_SOURCE_BYTES` = 256 KiB) and `Limits::max_value_depth` (default 256, max `MAX_VALUE_DEPTH_LIMIT` = 256).
- **Optional `locale` feature & pluggable `LocaleProvider`:** the default `locale` feature uses ICU4X compiled CLDR tables. Disabling `locale` (`default-features = false`) drops ~5 MB of CLDR data and falls back to UTC ISO-8601 dates, decimal `toString` for numbers/BigInts, and NFC UTF-16 `localeCompare` while still validating locale tags and options. `Runtime::locale(...)` plugs in any `Send + Sync` `LocaleProvider` (for example, delegating to browser `Intl` via `wasm-bindgen` on `wasm32`); it is host configuration and not hashed into `build_id()` or saved in snapshots.
- **Additional Rust host helpers:** `HostError::located` (`HostValue::Located`) for host errors caught with custom fields at the guest call site; `Runtime::program_lines` to map prelude-wrapped errors back to user lines; cheaply cloneable `Runtime`, `'static` `Program`, and `Runtime::offload(false)` to keep async runs on the polling thread.

## Persistence and compatibility

When guest code performs an effect, the matching handler pauses its [pending work](../docs/reference.md#pending-work-in-a-guest-handler). Each resume gets a copy of the waiting tasks and queued callbacks. A host call already in flight runs once and supplies its result to each copy. Use `await k.abort()` to run cleanup, including the `finally` blocks of waiting callers. Dropping the continuation skips cleanup.

Ordinary Rust snapshots use format **30**, snapshots containing value labels use **32**, and portable guest continuations use **5** inside the authenticated envelope. A labels build can read compatible plain snapshots. A plain reader refuses label-bearing state. Restore requires the same build and compatible program, globals and options. The TypeScript VM has a separate payload format. Drain or finish existing work on its original build before upgrading.

Use `HostContinuation::try_to_bytes()` to handle export failure. A durable call changes owner only after a successful export or replacement. Sealing requires a secure source of entropy and cross-process use requires the same 32-byte key. Set up entropy explicitly on targets that lack it. Opening an existing envelope and executing a precompiled module do not require new randomness.

## Architecture & Intentional Differences

- **Write-barrier trail CoW worlds:** The first write to captured state records a before-image. Isolated shots remap their own objects and preserve aliases between views. Outer objects and explicit shared cells keep their identity.
- **Compact layouts:** On 64-bit targets a value slot occupies 8 bytes, an instruction 12 bytes and an object 64 bytes. Snapshots record logical state and rebuild shapes, inline caches and collector state on restore.
- **Incremental work:** Generator frames, pending requests, dictionary entries and trail references carry cursors between steps. Incremental steps stay within 73,728 visits at the largest tested budget. The initial root scan and explicit trimming are separate operations.
- **Ephemeron GC & lazy built-ins:** `collector.rs` runs an incremental, non-moving mark-sweep collector at safe points with true ephemeron tracing for `WeakMap`/`WeakSet` (zero-cost when no weak collections are live). Built-in groups (`RegExp`, `Date`, typed arrays, `Fx` via `LAZY_EFFECTS`) initialize lazily on first use.
- **Threading & `wasm32`:** synchronous runs stay on the calling thread; async runs (`execute_async`/`run_async`) offload compute past 1 ms to a worker unless `Runtime::offload(false)` is set, while host calls always run on the executor in order. On `wasm32-unknown-unknown` (no threads), runs yield cooperatively to the executor, clocks use `performance.now()` / `Date.now()` via `web-time`, `ThreadCpu` falls back to wall-clock time, and a synchronous run that blocks on pending host work fails cleanly with `ExecutionFailure`.
- **Safe parsing & regex limits:** nesting depth is bounded up front in O(input) (`MAX_COMPILE_LEVELS` = 65,536) before spawning a sized parser stack, and regex literals validate syntax at compile time while compiling lazily at evaluation time inside the run's limits.
- **Known intentional differences from TypeScript:**
  - Performing or resuming an effect across an implicit native coercion (`valueOf`, `toString`, computed property key) throws a `TypeError` (matching the VM's `parkable()` rule for host calls).
  - Guest `k.toBytes()` follows Rust's `"code is never saved"` + SHA-256 program digest invariant (portable across processes running the same program), whereas TypeScript bundles compiled bytecode units inside the envelope. Snapshots likewise resume only within the implementation and build that created them.
  - `DataView` crosses to a sync host function as a zero-copy `HostValue::TypedArray` (`TypedKind::DataView`), whereas the TypeScript boundary copies the view's bytes.
  - `Date` and decimal `Number`/`BigInt` locale formatting use ICU4X (recorded in `conformance/date-locale.differences.json` and `conformance/number-locale.differences.json`); non-decimal `NumberFormat` styles/notations (`percent`, `currency`, `unit`, `scientific`, `engineering`, `compact`) validate and throw a `RangeError` in Rust.
  - TypeScript-only exports `parseProgram`, `formatLocation`, and `moduleName` do not exist in Rust (`Runtime::compile` validates and compiles without exposing an ESTree AST).

## Parity & Known Issues

Apart from the intentional differences above, Rust is held to parity with `src/` via conformance recordings (`conformance/cases/*.js`, `host.json`, `boundary.json`, `streaming.json`), the 58-program effects differential suite (`tests/differential_effects.rs`), Rust-only feature suites (`heap.rs`, `clock.rs`, `typed.rs`, `value_depth.rs`, `session.rs`, `live_session.rs`, `modules.rs`, `readme.rs`), and `test262`.

Known limitations:
- Backtracking inside a single `regress` regex match cannot be interrupted mid-match; bound untrusted patterns or inputs.
- Snapshots check header integrity, but resuming a maliciously forged snapshot is not fully hardened against safe-Rust panics: treat saved snapshots as trusted state (whereas `k.toBytes()` continuation envelopes are authenticated and encrypted under `continuation_key`).
- The VM discards host-supplied deep `HostValue`/`Data` trees iteratively without stack overflow, but dropping a deeply nested (~10,000+ levels) `HostValue` created by host code itself uses Rust's recursive drop.
- On `wasm32`, a future-driven run waiting on a host call checks its timeout on the next poll.

## Commands

Run from `rust/`:

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p forkscript --features labels --all-targets -- -D warnings
cargo clippy --locked -p forkscript --no-default-features --all-targets -- -D warnings
cargo clippy --locked --target wasm32-unknown-unknown -p forkscript --all-targets -- -D warnings
cargo test --locked --workspace                                         # includes differential & conformance suites
cargo test --locked -p forkscript --no-default-features --test no_compiler
cargo test --locked -p forkscript --no-default-features --features compiler,preserve-order --test locale_fallback
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript-bench --test conformance
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript --test effects
FORKSCRIPT_GC_STRESS=1 cargo test --locked -p forkscript --test effects
bash test262/run.sh                                                     # test262 parity
```

Layout: `crates/psychoscript` (compiler on `oxc_parser`, VM, standard library, effects/worlds, host functions, snapshots, `thread_clock`), `conformance/`, `bench/`, `test262/`.

Rules: pure Rust and few dependencies, `#![deny(unsafe_code)]` (except `thread_clock`, each block one documented OS call), never panic on user input, and unsupported syntax throws `UnsupportedSyntax` with a source location.

## Attribution & License

ForkScript is an independent fork of [PsychoScript](https://github.com/anomalyco/psychoscript), licensed under the [MIT License](../LICENSE).
