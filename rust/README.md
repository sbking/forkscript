# forkscript (Rust)

The pure-Rust embeddable VM for **ForkScript**: a confined, resumable JavaScript bytecode interpreter with **algebraic effects**, **multi-shot transactional worlds**, **async handler propagation**, **delimited Promise sub-schedulers**, **linear/affine resource guards**, **host effect comodels**, and **authenticated portable continuations** — with no Bun, Node, or other JS engine at build or run time.

Built on [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), verified against ForkScript's TypeScript reference oracle via a shared 32-case differential conformance suite (normal + round-trip modes), with **zero runtime tax** (`-1.31%` wall-clock / `-0.21%` retired instructions across 16 non-effect benchmarks vs upstream PsychoScript).

## Use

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
        HostEffect::new(|arg, k, _call| {
            let n = arg.as_f64().unwrap_or(0.0);
            let outcome = k.resume(HostValue::from(n * 10.0));
            Ok(outcome.result.map(HostValue::from).unwrap_or(HostValue::Undefined))
        }),
    )])
    .limits(Limits { timeout_ms: Some(5_000), ..Default::default() });

let outcome = runtime.execute("return double(Effect.perform('Ask', 2.1))");
```

### Portable Host Continuations

Host effect handlers receive a `HostContinuation` handle supporting `.resume(val)`, `.throw(err)`, `.abort(reason)`, `.clone()` (plus async variants), and `.to_bytes()`, which seals the suspended run into an authenticated, encrypted continuation envelope. Another `Runtime` sharing the same `continuation_key` and compiled program can resume it with hot-swapped `effects` via `Runtime::resume_continuation`, `throw_continuation`, or `abort_continuation`.

### API Mapping

| TypeScript (`src/index.ts`) | Rust (`crates/forkscript/src/lib.rs`) |
|---|---|
| `Runtime.make({ globals, effects, continuationKey, modules, limits, translate })` | `Runtime::make().globals(..).effects(..).continuation_key(..).modules(..).limits(..).translate(..)` |
| `Host.fn`, `Host.durableFn`, `Host.effect`, `Host.namespace` | `HostFunction`, `DurableFunction`, `HostEffect`, `Namespace` |
| `Host.fail`, `Host.missing` | `Failure::new`, `Failure::missing` |
| `runtime.execute`, `runtime.program`, `runtime.compile`, `runtime.resume` | `execute`/`execute_async`, `program`, `compile`, `resume`/`resume_bytes` |
| `runtime.resumeContinuation` / `throwContinuation` / `abortContinuation` | `resume_continuation` / `throw_continuation` / `abort_continuation` (+ `_async`) |
| `toBytes`, `fromBytes` | `to_bytes`, `from_bytes` |
| `limits.timeoutMs`, `limits.maxOutputBytes` | `Limits::timeout_ms`, `Limits::max_output_bytes` |
| `translate: { functions, promises }` | `Translate { functions, promises }` |
| an `AbortSignal` | dropping the future or the `Program` |

## Feature Parity & Architectural Highlights

- **Full algebraic effects parity with TypeScript:** `Effect.op` (unforgeable lexical keys), `Effect.named`, `Effect.perform`, `Effect.handle` (`shallow`, `oneShot`, `isolate`), `Effect.shallow`, `Effect.shared`, `Effect.guard` (`oneShotOnly`, `allowSerialize`, `onFork`, `onSuspend`, `onAbort`), `Effect.runDelimited`, `Effect.explorePromises`, `Effect.serialize`/`deserialize`, `Continuation.fromBytes`, `k.resume`/`resumeShallow`/`throw`/`abort`/`clone`/`toBytes`, and the 3-level progressive SDK (`defineEffect`, `returns`, `Effect.intercept`/`handler`/`collector`, `Handlers.*`).
- **Write-barrier trail-based CoW worlds:** `Heap::world` is packed alongside the single-byte GC+trail write barrier so non-effect JS runs at zero extra cost while multi-shot continuations preserve capture-time state in O(mutated objects) with incremental GC reclamation.
- **Zero-new-dependency continuation sealing:** Pure safe Rust SHA-256, HMAC-SHA256, and SHA-256-CTR verified byte-for-byte against RFC 4231 and the TypeScript wire conformance vector (`FRKSEAL1` header), with fail-closed OS CSPRNG key/nonce generation and SHA-256 program digest binding.
- **Rust-only capabilities:** `Limits::max_heap_bytes` (including trail & before-image accounting), `Clock::ThreadCpu`, `Limits::slice_ms`, `TranslateFunctions::Mark`, `Limits::max_value_depth`, zero-copy borrowed `TypedArray` views for sync host calls, and lazy built-in groups (`LAZY_EFFECTS`).
- **Known intentional differences from TypeScript:**
  - Performing or resuming an effect across an implicit native coercion (`valueOf`, `toString`, computed property key) throws a `TypeError` (matching PsychoScript Rust's `parkable()` rule for host calls).
  - Guest `k.toBytes()` follows Rust's `"code is never saved"` + SHA-256 program digest invariant (portable across processes/runtimes running the same script/bundle), whereas TypeScript bundles compiled bytecode units inside the envelope.
  - `Date` and `Number`/`BigInt` locale formatting use ICU4X (recorded in `conformance/date-locale.differences.json` and `conformance/number-locale.differences.json`).

## Commands

Run from `rust/`:

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace                                   # includes 32-case TS <-> Rust differential suite & all conformance recordings
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript --test effects
FORKSCRIPT_GC_STRESS=1 cargo test --locked -p forkscript --test effects
```

## Attribution & License

ForkScript is a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), licensed under the [MIT License](../LICENSE).
