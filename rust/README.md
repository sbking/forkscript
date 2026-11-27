# forkscript (Rust)

**Save-scum your JavaScript — from pure Rust.**

`forkscript` is an embeddable, sandboxed JavaScript bytecode VM written in pure Rust (zero Node, Bun, or external JS engine at build or run time). It lets your Rust host pause a running JS program mid-function, fork that paused moment into multiple isolated transactional timelines, abort unwanted branches with automatic `finally` cleanup, explore every `Promise.all` interleaving deterministically, or freeze the paused call stack into ~1 KB of encrypted bytes (`FRKSEAL1`) and resume it later in another process.

Built on [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), verified against ForkScript's TypeScript reference oracle via a shared 32-case differential test suite (normal + round-trip modes), with no added interpreter overhead on JavaScript that doesn't use effects (`-1.31%` wall-clock / `-0.21%` retired instructions across 16 benchmarks vs upstream PsychoScript, within noise).

## Quick Example

```rust
use forkscript::{HostEffect, HostFunction, HostValue, Limits, Runtime};

let runtime = Runtime::make()
    .continuation_key([0x42u8; 32])
    .globals(|_run| [(
        "double",
        HostFunction::new(|args, _| HostValue::from(args[0].as_f64().unwrap_or(0.0) * 2.0)),
    )])
    .effects(|_run| [(
        "Ask",
        // Guest calls Effect.perform("Ask", 2.1) -> pauses & hands `k` to Rust
        HostEffect::new(|arg, k, _call| {
            let n = arg.as_f64().unwrap_or(0.0);
            // Resume right after Effect.perform with `n * 10.0` (or call k.to_bytes() to save it!)
            let outcome = k.resume(HostValue::from(n * 10.0));
            Ok(outcome.result.map(HostValue::from).unwrap_or(HostValue::Undefined))
        }),
    )])
    .limits(Limits { timeout_ms: Some(5_000), ..Default::default() });

let outcome = runtime.execute("return double(Effect.perform('Ask', 2.1))");
```

Inside guest JavaScript, the full composable SDK (`defineEffect`, `Effect.intercept`, `Effect.collector`, `Effect.handler`, `Handlers.use(...).run(...)`, `Effect.shared`, `Effect.guard`, `Effect.explorePromises`) works identically to the TypeScript runtime — see the [root README](../README.md) for guided examples.

### Portable Host Continuations

`HostEffect` handlers receive a `HostContinuation` handle supporting `.resume(val)`, `.throw(err)`, `.abort(reason)`, `.clone()` (plus async variants), and `.to_bytes()`, sealing the paused execution into an authenticated Encrypt-then-MAC `FRKSEAL1` envelope. Another `Runtime` sharing the same `continuation_key` and compiled program can wake it up with hot-swapped `effects` via `Runtime::resume_continuation`, `throw_continuation`, or `abort_continuation`.

### TypeScript ↔ Rust API Mapping

| TypeScript (`forkscript`) | Rust (`forkscript` crate) |
|---|---|
| `Runtime.make({ globals, effects, continuationKey, modules, limits, translate })` | `Runtime::make().globals(..).effects(..).continuation_key(..).modules(..).limits(..).translate(..)` |
| `Host.fn`, `Host.durableFn`, `Host.effect`, `Host.namespace` | `HostFunction`, `DurableFunction`, `HostEffect`, `Namespace` |
| `Host.fail`, `Host.missing` | `Failure::new`, `Failure::missing` |
| `runtime.execute`, `runtime.program`, `runtime.compile`, `runtime.resume` | `execute`/`execute_async`, `program`, `compile`, `resume`/`resume_bytes` |
| `runtime.resumeContinuation` / `throwContinuation` / `abortContinuation` | `resume_continuation` / `throw_continuation` / `abort_continuation` (+ `_async`) |
| `toBytes`, `fromBytes` | `to_bytes`, `from_bytes` |
| `limits.timeoutMs`, `limits.maxOutputBytes` | `Limits::timeout_ms`, `Limits::max_output_bytes` |
| `translate: { functions, promises }` | `Translate { functions, promises }` |
| `AbortSignal` | dropping the future or the `Program` |

## Architecture & Intentional Differences

- **Write-barrier trail CoW worlds:** `Heap::world` is packed alongside the single-byte GC + trail write barrier so non-effect JS pays zero extra cost while multi-shot continuations preserve capture-time state in O(mutated objects) with incremental GC reclamation.
- **Zero-new-dependency continuation sealing:** Pure safe Rust SHA-256, HMAC-SHA256, and SHA-256-CTR verified byte-for-byte against RFC 4231 and the TypeScript `FRKSEAL1` wire vector, with fail-closed OS CSPRNG nonces and SHA-256 program digest binding.
- **Rust-only limits & features:** `Limits::max_heap_bytes` (including trail & before-image accounting), `Clock::ThreadCpu`, `Limits::slice_ms`, `TranslateFunctions::Mark`, `Limits::max_value_depth`, zero-copy borrowed `TypedArray` views for sync host calls, and lazy built-in initialization (`LAZY_EFFECTS`).
- **Known intentional differences from TypeScript:**
  - Performing or resuming an effect across an implicit native coercion (`valueOf`, `toString`, computed property key) throws a `TypeError` (matching PsychoScript Rust's `parkable()` rule for host calls).
  - Guest `k.toBytes()` follows Rust's `"code is never saved"` + SHA-256 program digest invariant (portable across processes running the same script/bundle), whereas TypeScript bundles compiled bytecode units inside the envelope.
  - `Date` and `Number`/`BigInt` locale formatting use ICU4X (recorded in `conformance/date-locale.differences.json` and `conformance/number-locale.differences.json`).

## Commands

Run from `rust/`:

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace                                   # includes 32-case TS <-> Rust differential suite & conformance recordings
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript --test effects
FORKSCRIPT_GC_STRESS=1 cargo test --locked -p forkscript --test effects
```

## Attribution & License

ForkScript is a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), licensed under the [MIT License](../LICENSE).
