# ForkScript

A confined, resumable JavaScript/TypeScript bytecode VM with **algebraic effects**, **multi-shot transactional worlds**, **delimited Promise sub-schedulers**, **linear/affine resource guards**, and **authenticated portable continuations** — implemented in both **TypeScript** and **pure Rust**, verified against a shared 32-case differential conformance suite, with **zero runtime tax** on non-effect JavaScript.

Built as a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), ForkScript keeps PsychoScript's confined security model (no ambient I/O, no `eval`, no prototype mutation, deterministic snapshots) and adds first-class delimited continuations without introducing any non-standard syntax. Guest programs are **100% valid TypeScript**.

## Install

```sh
# TypeScript / JavaScript (Node >= 24 or Bun >= 1.4, zero Effect dependency)
npm install forkscript
bun add forkscript

# Optional Effect TS host bridge (forkscript/effect)
npm install forkscript effect
```

```toml
# Pure Rust embeddable VM (zero JS engine at build or run time)
[dependencies]
forkscript = "0.1.0-alpha.1"
```

## Progressive 3-Level SDK (100% Valid TypeScript)

ForkScript programs use ordinary TypeScript functions, `try`/`finally`, `async`/`await`, and `Promise.all` — no custom keywords or language extensions.

### Level 1 — Typed Effects & Tail-Resumptive Interception

Define an effect interface with `defineEffect` and supply an implementation with `Effect.intercept`. Call sites look like regular synchronous function calls:

```ts
import { Runtime } from "forkscript"

const runtime = Runtime.make()

const result = await runtime.execute(`
  const Weather = defineEffect("Weather", {
    tempC: (city) => returns(),
  })

  const mock = Effect.intercept(Weather, {
    tempC: (city) => (city === "Denver" ? 18 : 22),
  })

  return mock.apply(() => Weather.tempC("Denver") * 9 / 5 + 32)
`)
// { ok: true, value: 64.4, metadata: null }
```

### Level 2 — Multi-Shot Branching, Transactional Worlds & Resource Cleanup

Use `Effect.handler` / `Effect.collector` (or low-level `Effect.handle` + `Effect.op`) to capture delimited continuations `k` and resume them zero, one, or many times. Each resumed shot executes in an **isolated transactional world** (mutations to objects, arrays, maps, sets, typed arrays, and closure cells inside the handler are automatically isolated per branch), while `Effect.shared(initial)` explicitly shares cross-branch state such as a budget counter.

Calling `k.abort(reason)` unwinds every active `finally` block and closes active `for...of` iterators while skipping user `catch` blocks, then runs any unreleased `Effect.guard` `onAbort` hooks:

```ts
const result = await runtime.execute(`
  const Branch = Effect.op("Branch")
  const Cost = Effect.op("Cost")

  const budget = Effect.shared(10)
  const pruned = Effect.shared(0)

  const paths = Effect.handle(() => {
    const trace = []
    const step1 = Effect.perform(Branch, ["fast", "expensive", "safe"])
    trace.push(step1)
    Effect.perform(Cost, step1 === "expensive" ? 9 : 3)
    const step2 = Effect.perform(Branch, ["finish", "extra"])
    trace.push(step2)
    Effect.perform(Cost, 2)
    return trace.join(" -> ")
  }, {
    return(v) { return [v] },
    [Branch](opts, k) {
      return opts.flatMap((o) => k.resume(o))
    },
    [Cost](amount, k) {
      if (budget.value < amount) {
        pruned.value += 1
        k.abort("over-budget")
        return []
      }
      budget.value -= amount
      return k.resume(undefined)
    },
  })

  return { paths, remaining: budget.value, pruned: pruned.value }
`)
// { paths: ["fast -> finish", "fast -> extra"], remaining: 0, pruned: 3 }
```

### Level 3 — Composable Pipelines, Host Comodels & Effect TS Integration

Compose handlers into reusable capability stacks with `Handlers.use` / `.provide` / `.concat`, or bridge effects directly to host code with `Host.effect`:

```ts
import { Host, Runtime } from "forkscript"

const key = crypto.getRandomValues(new Uint8Array(32))
let saved: Uint8Array | undefined

// Worker A: pause mid-execution to authenticated, encrypted continuation bytes
const workerA = Runtime.make({
  continuationKey: key,
  effects: () => ({
    WaitForApproval: Host.effect((_payload, k) => {
      saved = k.toBytes()
      return { status: "parked", bytes: saved.length }
    }),
  }),
})

await workerA.execute(`
  const draft = { amount: 250, currency: "USD" }
  const approved = Effect.perform("WaitForApproval", draft)
  return approved ? "charged " + draft.amount : "cancelled"
`)

// Worker B (different process, hot-swapped handlers): authenticate & resume
const workerB = Runtime.make({
  continuationKey: key,
  effects: () => ({
    WaitForApproval: Host.fn(() => true),
  }),
})

const resumed = await workerB.resumeContinuation(saved!, true)
// { ok: true, value: "charged 250", metadata: null }
```

When using [Effect](https://effect.website) as your host control plane, import from `forkscript/effect`: `Host.effect` handlers return `Effect<A, E, R>`, service requirements flow into `Runtime<R>`, `HostContinuation` methods (`resume`, `throw`, `abort`) return native `Effect`s wired to the resuming fiber's context and abort signal, and fiber interruption cancels in-flight VM host work.

## Authenticated Portable Continuations

Both guest continuations (`k.toBytes()` / `Continuation.fromBytes(bytes)`) and host continuations (`k.toBytes()` / `runtime.resumeContinuation(bytes, value)`) are wrapped in a zero-dependency synchronous Encrypt-then-MAC envelope (`FRKSEAL1` wire header):

- Domain-separated encryption and authentication keys derived from `continuationKey` (ephemeral per-runtime CSPRNG key by default; pass a shared 32-byte key for cross-process / cross-worker migration).
- 16-byte CSPRNG nonce, SHA-256-CTR encryption, constant-time HMAC-SHA256 verification over header + domain + nonce + ciphertext, and private byte-copying before MAC verification.
- Atomic staged decode before committing to live VM worlds, schedulers, or promise tables.
- `ResourceGuard` hooks (`allowSerialize: false` / `onSuspend`) run before sealing so non-serializable handles fail cleanly or dehydrate first.

## Deterministic Concurrency (`Effect.runDelimited` & `Effect.explorePromises`)

`Effect.runDelimited` traps every Promise microtask spawned inside an `async` workflow into a delimited sub-scheduler controlled by `Effect.Schedule`. `Effect.explorePromises` uses multi-shot transactional worlds on top of it to exhaustively explore interleavings of straight-line `async`/`await` + `Promise.all` code and find race conditions deterministically:

```ts
const outcomes = await runtime.execute(`
  return Effect.explorePromises(async () => {
    const account = { balance: 100 }
    async function deposit(amount) {
      await Promise.resolve()
      const current = account.balance
      await Promise.resolve()
      account.balance = current + amount
    }
    await Promise.all([deposit(10), deposit(25)])
    return account.balance
  })
`)
// Finds all 20 interleavings and surfaces the lost-update bugs: 110, 125, and 135
```

## Benchmarks

Measured on Apple Silicon macOS (`--release` with thin LTO for Rust; Bun for TypeScript), comparing ForkScript against the upstream PsychoScript baseline (`abd7ad3`):

### 1. Zero-Tax Proof (Non-Effect JavaScript)

| Implementation | Benchmark Suite | Geomean Wall-Clock Delta | Geomean Retired-Instructions Delta |
|---|---|---:|---:|
| **Rust VM (`--release`)** | 16 PsychoScript workloads (numeric loops, fib, array callbacks, promise/tool fan-out, JSON, generators, Map/Set, typed arrays) | **`-1.31%`** | **`-0.21%`** |
| **TypeScript VM (Bun)** | 14 PsychoScript workloads | **`-1.69%`** | — |

Non-effect JavaScript pays zero overhead: `Effect` globals initialize lazily on first touch, `vm.handlerDepth === 0` short-circuits async handler capture in O(1), and the Rust VM packs the active world tag beside a single-byte merged GC + CoW trail write barrier while keeping `Kind` at 32 bytes.

### 2. Algebraic Effect Throughput & Transactional Worlds

| Benchmark | Rust VM (`--release`) | TypeScript VM (Bun) |
|---|---:|---:|
| One-shot `Effect.perform` / `k.resume` (`{ oneShot: true }`) | **2.23M ops/s** (`448 ns/op`) | **740K ops/s** (`1.4 µs/op`) |
| Multi-shot default `Effect.perform` / `k.resume` | **1.48M ops/s** (`677 ns/op`) | **627K ops/s** (`1.6 µs/op`) |
| Level 1 `Effect.intercept` | **1.11M ops/s** (`901 ns/op`) | — |
| Transactional worlds (`isolate: true`, 200-obj graph, 64 leaves) | **2.84 ms** (**1.32× faster** than manual `structuredClone` at `3.76 ms`) | **13.07 ms** |
| Outer-world shared catalog + local transactional world (64 leaves) | **0.21 ms** (**17.9× faster** than `structuredClone`) | — |
| Guest continuation `toBytes` + `fromBytes` + `resume` (small frame) | **54 µs/rt** (`921 B`) | **189 µs/rt** (`2,860 B`, bundles bytecode) |
| Guest continuation `toBytes` + `fromBytes` + `resume` (100-obj state) | **318 µs/rt** (`6,202 B`) | — |
| Host cross-runtime `pause -> to_bytes -> resume_continuation` | **391 µs/rt** (`1,896 B`) | — |

## Flagship Demos & Interactive Website

Run all four 100%-valid-TypeScript demos against the real ForkScript VM with `bun run examples/verify.ts`:

- [`examples/01-durable-branching-agent.ts`](examples/01-durable-branching-agent.ts) — Tree-of-thought AI agent with isolated transactional worlds, shared token budget, `k.abort()` lock cleanup, continuation pause/tamper-rejection/resume across runtimes, and an `forkscript/effect` `Layer` variant.
- [`examples/02-deterministic-fault-simulation.ts`](examples/02-deterministic-fault-simulation.ts) — Exhaustive interleaving exploration and deterministic multi-shot fault injection over `async/await` + `Promise.all`.
- [`examples/03-seaside-multitab-flow.ts`](examples/03-seaside-multitab-flow.ts) — Seaside-style multi-tab / back-button checkout flow driven by straight-line code and portable continuation tokens.
- [`examples/04-smc-probabilistic-and-sandbox.ts`](examples/04-smc-probabilistic-and-sandbox.ts) — Sequential Monte Carlo particle filtering (`k.clone()` / `k.abort()`) and attenuated lexical capability sandboxes (`{ lexical: true }`, `oneShotOnly` `ResourceGuard`).

The [`website/`](website/) directory contains the **Chrono-Prism** interactive showcase and live in-browser ForkScript VM workbench (WebGPU + Canvas2D fallback, Web Audio synthesis, and four editable playgrounds running the real ForkScript VM in-browser).

## Security Model & Limits

ForkScript inherits PsychoScript's strict confinement guarantees:

- **No ambient I/O:** No `fetch`, `fs`, `process`, timers, or host globals; programs only reach capabilities passed explicitly in `globals` or `effects`.
- **No dynamic code or prototype mutation:** Strict mode only; no `eval`, `Function`, `with`, `Object.setPrototypeOf`, `__proto__`, `Proxy`, or `Reflect`.
- **Unforgeable lexical capabilities:** `Effect.op("Name")` creates lexically scoped capabilities that cannot be intercepted by string name or wildcard handlers.
- **Authenticated continuation envelopes:** Encrypted Encrypt-then-MAC envelopes reject tampered or wrong-key bytes before decoding any record; Rust additionally binds continuations with a SHA-256 program digest over source + compiled templates.
- **Resource bounds:** `limits.timeoutMs`, `limits.maxOutputBytes`, and (in Rust) `Limits::max_heap_bytes`, `Limits::clock` (`Clock::ThreadCpu`), `Limits::slice_ms`, and `Limits::max_value_depth`. See [`rust/README.md`](rust/README.md) for Rust-specific options and [`interpreter-support.md`](interpreter-support.md) for the JavaScript language support matrix.

## Attribution & License

ForkScript is a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), licensed under the [MIT License](LICENSE).
