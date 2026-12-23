# forkscript (Rust)

Rules and verification gates for `rust/`. Complements the repository root `AGENTS.md` (TypeScript reference workflow and required Pre-PR verification matrix) and `rust/README.md` (API and design overview).

For each `upstream/dev` sync, follow the [two-parent workflow](../AGENTS.md#upstream-sync). Keep one library at `crates/psychoscript` with the package name `forkscript`. The only other members are `bench` and `test262`.

## Scope & Boundaries

- **Generic crates stay generic:** `forkscript` is a generic language/embedding crate — zero widget-specific or app-specific code (host/widget glue belongs in consumers like `opencode`).
- **Unsafe code:** `#![deny(unsafe_code)]` across `forkscript`; only `src/thread_clock.rs` is exempt (one documented OS thread-CPU syscall per block).
- **Toolchain & features:** Rust toolchain is pinned by `rust/rust-toolchain.toml` (`1.99.1`). Avoid new dependencies without strong justification. `forkscript` enables `compiler`, `locale` and `preserve-order` by default and must always build and lint with default features, `--no-default-features`, `--features labels`, and `wasm32-unknown-unknown`.
- **No TypeScript mode:** never add TypeScript syntax stripping to ForkScript (`oxc` type stripping belongs in hosts).
- **Untrusted input:** never panic on user input; unsupported syntax throws `UnsupportedSyntax` with a source location.

## Engineering Discipline

- **Minimal, targeted diffs:** smallest change that solves the task — no drive-by refactors, cleanups, or scope creep.
- **No workarounds:** fix root causes cleanly.
- **Correctness first, then performance.**
- **Fixes in their own PR:** any agent-observable language behavior fix goes in **both** `src/` (TS) and `rust/` in one dedicated PR. Code Mode (`src/`) must never degrade — any TS change Code Mode could observe must be opt-in.
- **TS/Rust alignment:** port only observable language behavior (ECMA-262 semantics, error messages/stacks, limits), never TS internals or platform quirks. Rust keeps its own typed-array design (always on, shared `Storage`, zero-copy lend to sync hosts) and Rust-only embedder APIs (`Session`, `LiveSession`, `CompiledModule`, `HostFunction::direct`/`HostCtx`, `Limits::{max_heap_bytes, max_source_bytes, clock, slice_ms}`, `Runtime::{locale, offload, measure_heap}`).
- **PR hygiene:** target `master`. Preserve the fork first parent and the accepted upstream commit as the second parent on upstream integrations. Keep PR descriptions short and include the empirical Pre-PR verification matrix from root `AGENTS.md`. Review workflow changes separately under the fork’s ownership.

## Durability & Portability

- **Pause/resume anywhere:** any run or `Session` can pause/save at any point, serialize via `to_bytes`/`from_bytes`, move to another machine/architecture, and resume cleanly in the same build (`build_id()`, `snapshot::FORMAT` = 22, `LABELED_FORMAT` = 24 for label-bearing state, deterministic formats 23 and 25, +4 for shared rejection markers, portable guest format 4, PSBC v5). Bump the format when its wire shape changes.
- **No GC state in snapshots:** resume starts a fresh GC cycle; never block pause waiting for GC to finish.
- **Locale-provider independent:** `Runtime::locale` is host configuration — never hash it into `build_id()` or save it in snapshots.
- **Limits & budgets carry across resume:** preserve `activeUs`/`activeMs`, `stretchUs`/`stretchTotalUs`, `totalUs`, and `waitedUs`, and record initialized lazy built-ins regardless of metering so save-without / resume-with matches.
- **No escaping heap handles:** `Val<'a>` cannot escape a `HostCtx` call. `LiveSession` is explicitly `!Send` and non-durable when using pinned roots or thread-local host state.
- **Iterative deep drops:** host-provided deep `HostValue`/`Data` drops inside the runtime must be iterative (`HostValue::discard` / `Data::discard`), never overflowing the native stack.

## Layout & Performance Invariants

- **`vm::layout` (enforced by tests):**
  - `offset_of!(Vm, stack) + size_of::<Vec<Slot>>() <= 512` (`offset_of!(Vm, stack) <= 488` for arm64 paired load/store; box cold/rare `Vm` state at the tail).
  - `size_of::<object::Kind>() == 32` (box payloads > 24 B).
  - Keep `Option<CallSite>` niche-packed (8 B).
- **Hot-path instruction bar (deterministic, any machine):** within **±0.1%** callgrind instruction count (`Ir`) against the pinned fork tip across all 9 standard bench programs (`numeric-loop`, `closure-recursion`, `array-callbacks`, `promise-fan-out`, `tool-fan-out`, `json-round-trip`, `generator-iteration`, `string-building`, `map-set-ops`), using release builds, equal-length binary paths, and `env -i` (run `bash scripts/callgrind-gate.sh` from `rust/`).
- **GC pause & allocation discipline:** GC steps must stay bounded (no unbounded fixpoint, sweep, or trim steps); keep `trace::<false>` zero-cost when no weak tables exist; hot loops must allocate 0 Rust heap allocs per iteration; 0 leaked bytes across lifetimes and GC cycles.

## Required Gates

Run from `rust/` unless noted.

A compiler-free build runs precompiled bytecode. Use `--no-default-features --features compiler,preserve-order` for the source-capable profile without locale data.

### 1. Static & cross-target

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p forkscript --features labels --all-targets -- -D warnings
cargo clippy --locked -p forkscript --no-default-features --all-targets -- -D warnings
cargo clippy --locked --target wasm32-unknown-unknown -p forkscript --all-targets -- -D warnings
cargo check --locked --target wasm32-unknown-unknown -p forkscript --no-default-features
```

### 2. Tests, durability & parity

```sh
cargo test --locked --workspace --no-fail-fast
cargo test --release --locked --workspace --no-fail-fast
cargo test --locked -p forkscript --test readme
cargo test --locked -p forkscript --features labels --test labels
cargo test --locked -p forkscript --no-default-features --test no_compiler
cargo test --locked -p forkscript --no-default-features --features compiler,preserve-order --test locale_fallback

# GC stress & durability round-trip
FORKSCRIPT_GC_STRESS=1 cargo test --locked -p forkscript
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript-bench --test conformance
# Also run when touching snapshot, session, modules, or clock:
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript --test snapshot --test session --test modules --test clock

# Recording drift (must leave 0 diff)
bun conformance/generate.ts && bun conformance/host.ts && bun conformance/boundary.ts && bun conformance/streaming.ts
git diff --exit-code -- conformance

# Compare the selected files, harnesses and both gap lists against the previous pin.
bash test262/run.sh
# Run again with a private full checkout and a fresh sync directory for the source harnesses.
TEST262_CHECKOUT="$FULL_TEST262_CHECKOUT" TEST262_FILES=target/test262-full bash test262/run.sh
```

### 3. Callgrind & Strobe gates

Set `FORK_TIP` to the full commit ID of the fork before integration. Use the same revision for both tools.

```sh
# Deterministic callgrind instruction gate (Linux, from rust/, <= +0.1% Ir vs the pinned fork):
bash scripts/callgrind-gate.sh --base "$FORK_TIP" --head . --max-pct 0.1
```

From repository root (`perf/rust.bench.ts`):

```sh
# Deterministic per-PR gates (safe on any machine): zero-alloc, no-leak, durable
./node_modules/.bin/strobe bench perf/rust.bench.ts --head . --check
# Hold snapshot and suspend sizes against the frozen fork tip.
./node_modules/.bin/strobe bench perf/rust.bench.ts --head . --check --base "$FORK_TIP" --noworse count.snapshot.bytes
./node_modules/.bin/strobe bench perf/rust.bench.ts --head . --check --base "$FORK_TIP" --noworse count.suspend.bytes

# Quiet-machine / overnight wall-clock CPU gates (bench-* cases driving forkscript-bench without the Counting
# allocator, noworse: 2% on cpu.work) — complements callgrind ±0.1% by catching cache misses, branch mispredictions,
# and atomic contention:
./node_modules/.bin/strobe bench perf/rust.bench.ts --base "$FORK_TIP" --head .
```

### 4. Crates.io release sanity

- Run `cargo semver-checks` and `cargo publish --dry-run`.
- Publish only from Linux or macOS — never Windows without `core.symlinks = true`, because crate `LICENSE` files are symlinks to `../../../LICENSE`.
