# EffScript Website (`website/`)

Interactive Risograph field-guide showcase and live in-browser EffScript VM playgrounds. Every interactive demo on the page runs inside the real EffScript bytecode VM (`site/vendor/effscript.js`, bundled from `src/index.ts`) and browser TypeScript stripper (`site/vendor/ts-strip.js`).

## Highlights

- **Hero — Live Editable Multiverse Comic:** Plain 10-line JavaScript (`choose(...)`, `abort(...)`, `try`/`finally`) executing live in the browser VM. Flip between **Fork all worlds** (`isolate: true`), **Run once** (`oneShot: true`), and **Shared heap** (`isolate: false`) to see transactional world isolation vs. heap mutation live, edit the code to sprout new panels, or poke the explorer 4 times to trigger a real `k.clone()` Easter egg.
- **01 · Portable Call Stacks (`#teleport`):** A real `for` loop paused via `Host.effect` that serializes its live continuation (`k.toBytes()`) into a `?stack=...` URL and resumes on a brand-new `Runtime` in another browser tab or side-by-side sibling pane.
- **02 · Deterministic Concurrency (`#races`):** Runs `Effect.explorePromises` live on straight-line `async/await` + `Promise.all` deposit code, fanning out all 20 microtask interleavings to expose lost updates and stepping through the failing trace line-by-line.
- **03 · Honest Engineering Spec (`#spec`):** Progressive 3-level valid TypeScript examples, Rust & TypeScript zero-tax benchmarks, "What it is / What it is not", and a collapsible "Under the hood" drawer.

## Development

From `website/tools/`:

```sh
bun install
bun run build-vm.mjs   # bundles src/index.ts + TypeScript stripper into site/vendor/
bun run dev.mjs 4747   # serves site/ locally
```

Attribution: EffScript is a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly).
