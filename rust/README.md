# forkscript (Rust)

`forkscript` is an embeddable, confined JavaScript bytecode VM written in pure Rust (no Node, Bun, or external JS engine at build or run time). It is an MIT-licensed fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly).

Upstream PsychoScript already pauses a running script and serializes its stack and heap. On top of that foundation, ForkScript adds algebraic effects with swappable handlers, multi-shot branching with isolated per-branch state, uncatchable `k.abort()` with `finally` cleanup, deterministic `async`/`await` race exploration, and authenticated encrypted continuations (`FRKSEAL1`).

The Rust VM is checked against ForkScript's TypeScript VM on a shared differential suite of 37 programs (normal and round-trip modes), on top of the language conformance suite inherited from PsychoScript. On 16 upstream PsychoScript benchmarks without effects, it runs within noise of upstream (`-1.31%` geomean wall time, `-0.21%` retired instructions).

## Install

```toml
[dependencies]
forkscript = "0.1.0-alpha.2"
```

## Quick Example

A Rust `HostEffect` catches an unhandled `defineEffect` call from guest JavaScript and can resume the captured continuation `k` multiple times. Everything the script ran before `Branch.choose(...)` executes once, while each `k.resume(...)` branch mutates its own isolated copy of `trace`:

```rust
use forkscript::{HostEffect, HostValue, Limits, Runtime};

let runtime = Runtime::make()
    .continuation_key([0x42u8; 32])
    .effects(|_run| [(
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
    const Branch = defineEffect("Branch", {
      choose: (options) => returns(),
    });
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

Inside guest JavaScript, the full composable SDK (`defineEffect`, `returns`, `Effect.intercept`, `Effect.collector`, `Effect.handler`, `Handlers.use(...).run(...)`, `Effect.shared`, `Effect.guard`, `Effect.explorePromises`, `Effect.explorePromisesReport`) works identically to the TypeScript runtime — see the [root README](../README.md) for guided examples.

### Portable Host Continuations

`HostEffect` handlers receive a `HostContinuation` handle (which implements `Clone`) supporting `.resume(val)`, `.throw(err)`, `.abort(reason)` (plus `_async` variants), and `.to_bytes()`, sealing the paused execution into an authenticated Encrypt-then-MAC `FRKSEAL1` envelope. Another `Runtime` sharing the same `continuation_key` and host `globals` can resume it with different `effects` via `Runtime::resume_continuation`, `throw_continuation`, or `abort_continuation` (and their `_async` variants). See the [pause and resume example](../README.md#3-pause-to-encrypted-bytes-resume-days-later-on-another-server) in the root README.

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
- **Zero-dependency continuation sealing:** Pure safe Rust SHA-256, HMAC-SHA256, and SHA-256-CTR verified byte-for-byte against RFC 4231 and the TypeScript `FRKSEAL1` wire vector, with fail-closed OS CSPRNG nonces and SHA-256 program digest binding.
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
cargo test --locked --workspace                                   # includes TS <-> Rust differential suite & conformance recordings
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript --test effects
FORKSCRIPT_GC_STRESS=1 cargo test --locked -p forkscript --test effects
```

## Attribution & License

ForkScript is a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), licensed under the [MIT License](../LICENSE).
