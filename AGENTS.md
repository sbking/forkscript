# ForkScript

- Confined, resumable JavaScript/TypeScript bytecode VM with algebraic effects, multi-shot transactional worlds, delimited Promise sub-schedulers, linear/affine resource guards, and authenticated portable continuations (`src/` reference TypeScript implementation, `forkscript` / `forkscript/sdk` / `forkscript/globals` (opt-in guest ambient types) / optional `forkscript/effect` exports, and `rust/crates/forkscript/` pure-Rust VM).
- TypeScript verification: run `bun run typecheck`, `bun test`, `bun run test:roundtrip` (or `FORKSCRIPT_ROUNDTRIP=1 bun test`), `bun run build`, `bun run pack` (which also typechecks and runs every README example from the packed tarball under Node and Bun), and `bun run examples/verify.ts`. Run one test command at a time when touching shared temp/pack state.
- Rust verification (from `rust/`): run `cargo fmt --all --check`, `cargo clippy --locked --workspace --all-targets -- -D warnings`, `cargo test --locked --workspace`, and `FORKSCRIPT_ROUNDTRIP=1` / `FORKSCRIPT_GC_STRESS=1` runs of `cargo test --locked -p forkscript --test effects`.
- After changing `src/prelude/` or opcodes, run `bun run script/prelude.ts` and commit `src/prelude/bytecode.json`.
- Keep `README.md`, `rust/README.md`, and `interpreter-support.md` in step with behavior changes.
- Keep `test/differential-effects-corpus.json` passing on both the TypeScript oracle (`test/differential-effects.test.ts`) and Rust (`rust/crates/forkscript/tests/differential_effects.rs`).
- VM code works on `Value`, not `unknown`. Only `src/effect/` imports `effect` (an optional peer dependency).
- `test262`: sync with `bun run script/sync-test262.ts <checkout>` at the revision in `test/test262/manifest.json`, then `bun test test/test262.test.ts`. Update `skipped.txt` with `bun run script/test262-report.ts --write`.
