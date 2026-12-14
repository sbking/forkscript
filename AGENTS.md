# ForkScript

## Repository layout

This repository contains only the ForkScript language, VMs, SDK, and tooling (no `website/`, `gpu/`, or `mobile/` trees):

- `src/`: reference TypeScript compiler, bytecode VM, standard library, snapshots, algebraic effects / CoW worlds, Promise API (`forkscript`), typed SDK (`forkscript/sdk`), opt-in guest ambient types (`forkscript/globals`), and optional Effect adapter (`src/effect/`, `forkscript/effect`).
- `packages/content-mapper/`: `@forkscript/content-mapper`, the TypeScript 7.1 content mapper and runtime loaders (Bun, Node 24+, Vite) for `.fork` guest files (zero dependencies; built with `bun run build` inside that package). Its standalone scanner locates spans for the editor. The VM parses the original source independently with the Acorn extension in `src/compiler/typescript.ts`. Verify both with original-source fixtures.
- `rust/`: pure-Rust embeddable VM workspace (`crates/psychoscript`, `bench`, `test262`, `conformance/`), held to parity with `src/` via conformance recordings and the shared effects differential corpus. See `rust/README.md` and `rust/AGENTS.md` for Rust-specific invariants and gates.
- `examples/`: runnable TypeScript examples verified with `bun run examples/verify.ts`.
- `perf/`: Strobe benchmark definitions (`perf/rust.bench.ts`).
- `script/`: build, tarball/README verification (`script/pack.ts`), prelude bytecode generation (`script/prelude.ts`), benchmarks, and test262 sync helpers.

## Upstream sync

1. Pin the fork tip, the last accepted upstream second parent and a reviewed tag on `upstream/dev`. Check ancestry and inspect the full upstream delta, including newly added paths.
2. Integrate on a separate branch. Keep the upstream core directory `rust/crates/psychoscript`, Cargo and npm identity `forkscript`, the mapper and the private `bench` and `test262` crates. Exclude the website, std, mobile, GPU, vendor patches and upstream release workflows.
3. Reconcile effect dispatch and unwind, first writes and aliasing, async ownership, GC roots, snapshots, source modes and host adapters against both parents. Check generated assets, licenses and actual archives. Preserve the frozen corpus and account for every skip and wire-format change.
4. After verification, land the exact tested tree on `master` as a two-parent merge, fork tip first and the pinned upstream commit second. Verify the parents, tree, merge base and a clean checkout. Record the accepted pin and compatibility changes in the changelog. Keep publication separate.

## Core conventions

- Keep the language generic: no app-specific code; hosts expose capabilities through `Host` (`Host.fn`, `Host.durableFn`, `Host.fx`, `Host.namespace`, `Host.observe`) and run programs with `Runtime.make` or `ForkScript.make`.
- Host APIs meant for long-running scripts must survive `program.suspend()` / `Runtime.resume()`: keep iteration or progress state as plain JSON cursors or handle IDs in VM state rather than open host async iterators or stateful host closures, which cannot be snapshotted and become `LostNative` after resume.
- VM code works on `Value`, not `unknown`. Only `src/effect/` imports `effect` (an optional peer dependency).
- After changing `src/prelude/` or opcodes, run `bun run script/prelude.ts` and commit `src/prelude/bytecode.json`.
- Keep `README.md`, `rust/README.md`, `CHANGELOG.md`, and `interpreter-support.md` in step with behavior changes.
- For changes to branching, scheduling or durable calls, [replay the independent model](script/differential/README.md) on both engines and compare host journals across eager and faulted cell sessions.
- Keep `test/differential-effects-corpus.json` passing on both the TypeScript oracle (`test/differential-effects.test.ts`) and Rust (`rust/crates/psychoscript/tests/differential_effects.rs`).

## Build & test commands

Use Bun. Run one test command at a time when touching shared temp or pack state.

### TypeScript

```sh
bun run typecheck
bun test
bun run test:roundtrip               # FORKSCRIPT_ROUNDTRIP=1 bun test
bun run build
bun run pack                         # packs tarball; typechecks & runs all README examples under Node and Bun
bun run test:content-mapper          # checks .fork files with tsc --runExternalCode and runs loaders
bun run examples/verify.ts
bun run check                        # typecheck + test + test:roundtrip + pack + test:content-mapper
```

- `test262`: sync with `bun run script/sync-test262.ts <checkout>` at the revision in `test/test262/manifest.json`, then `bun test test/test262.test.ts`. Inspect changed pass and skip lists individually before updating expectations.

### Rust (run from `rust/`)

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p forkscript --features labels --all-targets -- -D warnings
cargo clippy --locked -p forkscript --no-default-features --all-targets -- -D warnings
cargo clippy --locked --target wasm32-unknown-unknown -p forkscript --all-targets -- -D warnings
cargo check --locked -p forkscript --target wasm32-unknown-unknown --no-default-features
cargo test --locked --workspace
cargo test --release --locked --workspace
cargo test --locked -p forkscript --features labels --test labels
cargo test --locked -p forkscript --no-default-features --test no_compiler
cargo test --locked -p forkscript --no-default-features --features compiler,preserve-order --test locale_fallback
cargo test --locked -p forkscript --test readme
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript-bench --test conformance
FORKSCRIPT_ROUNDTRIP=1 cargo test --locked -p forkscript --test effects
FORKSCRIPT_GC_STRESS=1 cargo test --locked -p forkscript --test effects
```

## Verification invariants

Before publishing or merging changes that touch the VM, snapshots, host boundary, or stdlib, verify each invariant empirically:

- **Durability:** suspend/resume, durable host calls, and `Session::save` / `Runtime::restore_session` remain intact (`bun run test:roundtrip`, `cargo test -p forkscript --test snapshot`, and `FORKSCRIPT_ROUNDTRIP=1` on affected Rust suites).
- **Portable snapshots & continuations:** snapshot wire format, build hashes, and v2 authenticated continuation envelopes (`k.toBytes()` / `fromBytes()` / `resumeContinuation`) remain intact without host pointers or unversioned layout assumptions.
- **TypeScript ↔ Rust alignment:** language semantics, ECMA-262 behavior, error stacks, host semantics, and algebraic effects stay aligned between `src/` and `rust/` (`bun run check`, Rust workspace + conformance + differential tests, `wasm32`, `--no-default-features`, and `FORKSCRIPT_GC_STRESS=1` where relevant).
