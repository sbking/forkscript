# Replay the effects model

Build the Rust adapter once, then run the same guest and bindings on both engines from the repository root.

```sh
(cd rust && cargo build --locked --release -p forkscript-bench --example differential)
out=$(mktemp -d)
export REVISION=$(git rev-parse HEAD)
OUT="$out/smoke" bun script/differential/run.mjs 0 100 1
OUT="$out/full" bun script/differential/run.mjs 0 10000 1
FORKSCRIPT_ROUNDTRIP=1 OUT="$out/roundtrip" bun script/differential/run.mjs 0 10000 1
mkdir "$out/cells"
OUT="$out/cells" bun script/differential/sessions.mjs
```

The three arguments are the first seed, count and stride. For a 1,000-seed stress sample, take 100 seeds from each consecutive block of 1,000. This covers every combination of isolation, generator suspension, property representation and lazy buffers.

```sh
for i in 0 1 2 3 4 5 6 7 8 9; do
  for rt in 0 1; do
    FORKSCRIPT_GC_STRESS=1 FORKSCRIPT_ROUNDTRIP=$rt OUT="$out/gc-$rt-$i" \
      bun script/differential/run.mjs "$((1000 * i))" 100 1
  done
done
```

- `model.mjs` uses separate random streams for actions, scheduling, IDs, faults and collection. It snapshots immutable arrays and slots, then computes the observations of 64 transitions without calling either engine. Time and promise deliveries are explicit inputs.
- `guest.js` runs inside each VM. It takes observations through overlapping views, object and map aliases, closures, host calls, nested handlers and a suspended generator. It tags values that a JSON boundary would lose. The two adapters report actual outcomes, logs, call keys, metadata and errors.
- The default workload varies all inputs. Set `VARIANT` to `buffer`, `dictionary`, `reverse` or `isolate` to flip one choice for the same seeds. Compare child-owned observations by token when reversing isolated siblings. A shared counter, an outer store or a shared branch can legitimately depend on order.
- `FORKSCRIPT_GC_STRESS=1` requests stress collection in Rust and collects Bun's heap at a seeded host call. `FORKSCRIPT_ROUNDTRIP=1` exercises each engine's own save and restore hooks. The Rust adapter uses a fresh run for each line.
- Each output prefix must be unused. The compressed journal records source and adapter digests, options, generated inputs and the complete observation shared by both engines and the model. Compare the summary's SHA-256 on replay. Seed zero also runs the frozen effects corpus and 128 diagnostic controls.
- On a mismatch, inspect the first different field or transition in `.failure.json`. The runner removes operations while preserving the failure, then reduces the width, prefix and schedule in `.minimal.json`. To reproduce a seed, use its number followed by `1 1` with the same flags and variant.
- `sessions.mjs` is a TypeScript-engine-only lane. Set `GEN_START` and `GEN_COUNT` to select a range. It compares eager and faulted cell state under the same durable host schedule, including checkpoints, cancellation, late delivery, aliasing and write faults. It checks ownership at each stop and verifies that releases leave no work.
