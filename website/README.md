# EffScript Website (`website/`)

Interactive showcase and live browser-VM workbench for **EffScript**, built around a two-act visual contrast and real in-browser execution of EffScript's algebraic effects, multi-shot transactional worlds, delimited Promise sub-schedulers, linear resource guards, and `EFFSEAL2` portable continuations.

## Structure

- **Act 0 (`LinearTime™`)**: An austere Swiss-archival compliance bureau facade (`index.html`, `styles.css`) that fractures when visitors invoke `perform(Reality.split)`.
- **Act 1 (`Chrono-Prism Stage`)**: Full-screen real-time ray-marched octahedral prism + spectral curl-noise caustics in WebGPU (`prism-gpu.js`) with an automatic Canvas2D fallback (`prism-2d.js`), shared bifurcating continuation-tree overlay (`prism-overlay.js`), procedural Web Audio continuum synthesis (`sound.js`, `prism-synth.worklet.js`), and a live EffScript VM spell/command console (`app.js`).
- **Act 2 (`Live Workbench & Spec`)**: Playable, editable playgrounds (`demos.js`) executing real EffScript bytecode in the browser (`vm-bridge.js`, `polyfills.js`, `vendor/effscript.js`, `vendor/ts-strip.js`):
  1. **Durable Branching AI Agent & `EFFSEAL2` Teleporter** — forks isolated candidate worlds, unwinds pruned `finally` cleanup on `k.abort()`, inspects `EFFSEAL2` envelopes byte-for-byte, tests 1-bit tamper rejection, and resumes on a fresh Runtime V2 (plus `?k=...` URL continuation teleportation).
  2. **Deterministic Concurrency & Fault-Injection Explorer** — compares buggy vs. fixed `async/await` + `Promise.all` transfer workflows under `Effect.explorePromises` + multi-shot fault injection.
  3. **Seaside Multi-Tab & Back-Button Checkout** — straight-line imperative wizard where every Back click and Fork Tab clones or restores real `EFFSEAL2` tokens with per-tab isolated state.
  4. **SMC Particle Filtering & Lexical Capability Sandbox** — 24-particle resampling tracker (`k.clone()` / `k.abort()`) alongside unforgeable `{ lexical: true }` capability and `oneShotOnly` `ResourceGuard` verifications.
  - Plus an interactive **3-Level Progressive SDK Tour** (`defineEffect`, `Effect.intercept`, `Effect.collector` / `Handlers.stack`).

## Query Parameters & Shortcuts

- `?linear` — opens at Act 0 (`LinearTime™`)
- `?prism` — skips directly to the live Chrono-Prism stage
- `?workbench` — opens directly at the interactive Workbench
- `?freeze=<seconds>` — freezes the Chrono-Prism shader at a deterministic timestamp
- `?k=<base64url>` — loads a serialized `EFFSEAL2` continuation straight into Lab 1 ready to resume

In Act 1: `F` forks reality, `S` seals an `EFFSEAL2` crystal, `A` aborts a branch, `1`–`4` switch active handler rings, `M` toggles procedural sound, `P` pauses motion, `W` enters the workbench, and `Esc` returns to `LinearTime™`.

## Development & Verification

From `website/tools/`:

```sh
bun install
bun run build-vm.mjs   # bundles src/index.ts + TypeScript stripper into site/vendor/
bun run dev.mjs 4747   # serves site/ with SSE hot reload
bun run check.mjs      # runs headless Chromium WebGPU + Canvas2D + E2E lab verification
```

Attribution: EffScript is a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly).
