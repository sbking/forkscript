# ForkScript

## Repository layout

This repository contains only the ForkScript language, VMs, SDK, and tooling (no `website/`, `gpu/`, or `mobile/` trees):

- `src/`: reference TypeScript compiler, bytecode VM, standard library, snapshots, algebraic effects / CoW worlds, Promise API (`forkscript`), typed SDK (`forkscript/sdk`), opt-in guest ambient types (`forkscript/globals`), and optional Effect adapter (`src/effect/`, `forkscript/effect`).
- `packages/content-mapper/`: `@forkscript/content-mapper`, the TypeScript 7.1 content mapper and runtime loaders (Bun, Node 24+, Vite) for `.fork` guest files (zero dependencies; built with `bun run build` inside that package). Its scanner mirrors `src/typescript.ts`'s tokenizer and statement rules — change both together.
- `rust/`: pure-Rust embeddable VM workspace (`crates/forkscript`, `bench`, `test262`, `conformance/`), held to parity with `src/` via conformance recordings and the shared effects differential corpus. See `rust/README.md` and `rust/AGENTS.md` for Rust-specific invariants and gates.
- `examples/`: runnable TypeScript examples verified with `bun run examples/verify.ts`.
- `perf/`: Strobe benchmark definitions (`perf/rust.bench.ts`).
- `script/`: build, tarball/README verification (`script/pack.ts`), prelude bytecode generation (`script/prelude.ts`), benchmarks, and test262 sync helpers.

## Core conventions

- Keep the language generic: no app-specific code; hosts expose capabilities through `Host` (`Host.fn`, `Host.durableFn`, `Host.fx`, `Host.namespace`, `Host.observe`) and run programs with `Runtime.make` or `ForkScript.make`.
- Host APIs meant for long-running scripts must survive `program.suspend()` / `Runtime.resume()`: keep iteration or progress state as plain JSON cursors or handle IDs in VM state rather than open host async iterators or stateful host closures, which cannot be snapshotted and become `LostNative` after resume.
- VM code works on `Value`, not `unknown`. Only `src/effect/` imports `effect` (an optional peer dependency).
- After changing `src/prelude/` or opcodes, run `bun run script/prelude.ts` and commit `src/prelude/bytecode.json`.
- Keep `README.md`, `rust/README.md`, `CHANGELOG.md`, and `interpreter-support.md` in step with behavior changes.
- Keep `test/differential-effects-corpus.json` passing on both the TypeScript oracle (`test/differential-effects.test.ts`) and Rust (`rust/crates/forkscript/tests/differential_effects.rs`).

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

- `test262`: sync with `bun run script/sync-test262.ts <checkout>` at the revision in `test/test262/manifest.json`, then `bun test test/test262.test.ts`. Update `skipped.txt` with `bun run script/test262-report.ts --write`.

### Rust (run from `rust/`)

```sh
cargo fmt --all --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p forkscript --no-default-features --all-targets -- -D warnings
cargo clippy --locked --target wasm32-unknown-unknown -p forkscript --all-targets -- -D warnings
cargo test --locked --workspace
cargo test --locked -p forkscript --no-default-features --test locale_fallback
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
