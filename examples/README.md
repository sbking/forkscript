# ForkScript Examples

Four runnable TypeScript examples showing algebraic effects, multi-shot transactional worlds, delimited Promise sub-schedulers, linear resource guards, and portable continuations running on the ForkScript VM.

| Example | File | What It Demonstrates |
| --- | --- | --- |
| **1. Durable Branching AI Agent** | [`01-durable-branching-agent.ts`](01-durable-branching-agent.ts) | Composable `Fx` layers (`Fx.intercept`, `Fx.collector`, `Fx.handler`, `Fx.use`), shared `Fx.shared` budget, isolated per-branch workspace overlays, `Host.fx` pause to portable continuation bytes, tamper rejection, hot-swapped V2 resume (Promise & `forkscript/effect` `Layer` variants). |
| **2. Deterministic Fault Simulation** | [`02-deterministic-fault-simulation.ts`](02-deterministic-fault-simulation.ts) | Runs identical straight-line `async`/`await` + `Promise.all` transfer code against real async I/O and under `Fx.explorePromises` + multi-shot `Fault` injection, catching lost-update races and double-charge bugs deterministically. |
| **3. Seaside Multi-Tab Web Flow** | [`03-seaside-multitab-flow.ts`](03-seaside-multitab-flow.ts) | Straight-line imperative checkout wizard with mutable locals (`cart`, `totalUsd`, `Map`) serialized into `?k=` continuation URL tokens, forked across tabs and rewound with Back without state leaks. |
| **4. SMC Particle Filter & Sandbox** | [`04-smc-probabilistic-and-sandbox.ts`](04-smc-probabilistic-and-sandbox.ts) | Sequential Monte Carlo robot trajectory tracking with `k.clone()` resampling and particle pruning, plus unforgeable lexical capabilities (`Fx.define(..., { lexical: true })`) and `Fx.guard` linear resource enforcement. |

## Running

```sh
bun run examples/verify.ts
```

Or run any example individually:

```sh
bun run examples/01-durable-branching-agent.ts
bun run examples/02-deterministic-fault-simulation.ts
bun run examples/03-seaside-multitab-flow.ts
bun run examples/04-smc-probabilistic-and-sandbox.ts
```
