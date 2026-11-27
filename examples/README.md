# ForkScript Flagship Demos

Four runnable TypeScript demos showing algebraic effects, multi-shot transactional worlds, delimited Promise sub-schedulers, linear resource guards, and authenticated portable continuations executing on the real ForkScript VM.

| Demo | File | What It Proves |
| --- | --- | --- |
| **1. Durable Branching AI Agent** | [`01-durable-branching-agent.ts`](01-durable-branching-agent.ts) | 3-level progressive SDK (`Effect.intercept`, `Effect.collector`, `Handlers.use`), shared `Effect.shared` budget, isolated per-branch filesystem overlays, `k.abort()` `finally` cleanup, `Host.effect` pause to sealed continuation bytes, tamper rejection, hot-swapped V2 resume (Promise & Effect TS `Layer` variants). |
| **2. Deterministic Fault Simulation** | [`02-deterministic-fault-simulation.ts`](02-deterministic-fault-simulation.ts) | Runs identical straight-line `async/await` + `Promise.all` transfer code on real async I/O and under `Effect.explorePromises` (`DelimitedScheduler`) + multi-shot `Fault` injection, catching lost-update races and double-charge bugs automatically. |
| **3. Seaside Multi-Tab Web Flow** | [`03-seaside-multitab-flow.ts`](03-seaside-multitab-flow.ts) | Straight-line imperative checkout wizard with mutable locals (`cart`, `totalUsd`, `Map`) sealed into `?k=` continuation URL tokens, forked across tabs and rewound with Back without state leaks. |
| **4. SMC Particle Filter & Sandbox** | [`04-smc-probabilistic-and-sandbox.ts`](04-smc-probabilistic-and-sandbox.ts) | Sequential Monte Carlo robot trajectory tracking with `k.clone()` resampling & `k.abort()` pruning, plus unforgeable lexical capabilities (`{ lexical: true }`) and linear `ResourceGuard` enforcement. |

## Running

```sh
bun run examples/verify.ts
```

Or run any demo individually:

```sh
bun run examples/01-durable-branching-agent.ts
bun run examples/02-deterministic-fault-simulation.ts
bun run examples/03-seaside-multitab-flow.ts
bun run examples/04-smc-probabilistic-and-sandbox.ts
```
