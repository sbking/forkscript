# Branching and continuation size

From the repository root, run `bun script/bench-branching.ts` for TypeScript. For Rust, run `cargo run --locked --release -p forkscript-bench --example branching` from `rust/`. Both run the same depth-12 DFS over two actors' moves, using isolated mutable state. Each iteration checks 8,191 visited nodes, 13 distinct terminal positions and conservation of the actors' total moves. The handler aborts repeated terminal positions. The runners discard five warm-ups and print nine timed samples in states per second and their median. Timing includes guest compilation and execution, not process startup or building the VM.

`bun script/bench-continuation-size.ts` compares a sealed guest continuation from a synthetic game loop with the same plaintext payload deflated before sealing. It verifies decryption and bounded decompression reproduce the original bytes. The second envelope uses a benchmark-only authentication domain; it is **not** a new `Continuation.fromBytes` format.

## Measured on Apple M3 Ultra

Baseline: `ab6dd54683db` with the same BigInt import fix as the candidate. Bun 1.4.4; Rust 1.99.1, release. Twelve paired launches per runtime, half baseline-first and half candidate-first, yielded 108 timed searches per version. Median states per second:

| VM | Baseline | Candidate | Ratio |
| --- | ---: | ---: | ---: |
| TypeScript | 332,076.54 | 358,447.82 | 1.0794× |
| Rust | 603,148.83 | 644,258.87 | 1.0682× |

TypeScript's CPU profile sampled object-property filling and graph cloning more often than world-parent lookup. An isolated synchronous branch with no handlers, guards or async state can now be aborted without copying its graph. The Rust profile showed both resumed shots and aborts spending time relocating objects and closure cells. Rust still validates the relocated graph on abort; it now reuses unchanged closure-cell index arrays and maps the root world without a hash-table allocation. These numbers describe this pruning workload, not general VM throughput.

The size prototype reduced one 5,440-byte envelope to 1,593 bytes. Production still reads and writes the existing format. For a compact production mode, prefer an opt-in reference to a host-registered, SHA-256-identified transitive code unit, bound to the bytecode ABI. A reader would authenticate first, then require an exact registered match without fetching code or falling back to a source name. The current non-cryptographic unit hash is not sufficient as the trust check. This avoids adding a synchronous inflater to browser builds or compressing secret continuation data together with guest-controlled input.
