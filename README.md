# ForkScript

**Algebraic effects, swappable handlers, and isolated multi-shot branching inside a confined JS/TS bytecode VM — written in TypeScript and pure Rust.**

[![CI](https://img.shields.io/github/actions/workflow/status/sbking/forkscript/ci.yml?branch=main&label=CI&style=flat-square)](https://github.com/sbking/forkscript/actions/workflows/ci.yml)
[![Rust CI](https://img.shields.io/github/actions/workflow/status/sbking/forkscript/check-rust.yml?branch=main&label=Rust&style=flat-square)](https://github.com/sbking/forkscript/actions/workflows/check-rust.yml)
[![npm](https://img.shields.io/npm/v/forkscript/alpha?label=npm&style=flat-square)](https://www.npmjs.com/package/forkscript)
[![crates.io](https://img.shields.io/crates/v/forkscript?label=crates.io&style=flat-square)](https://crates.io/crates/forkscript)

[![ForkScript interactive 3D Eurorack effect patchbay and 10 live browser apps at forkscript.com](https://raw.githubusercontent.com/sbking/forkscript/main/.github/assets/showcase-hero.webp)](https://forkscript.com)

> **Try it live at [forkscript.com](https://forkscript.com)** — wire effect handlers on a 3D Eurorack patchbay or launch 10 browser apps running the real ForkScript VM in Web Workers ([showcase source](https://github.com/sbking/forkscript-website)).

ForkScript is an independent, MIT-licensed fork of [PsychoScript](https://github.com/anomalyco/psychoscript). Upstream PsychoScript already runs confined JavaScript in a bytecode VM that can pause execution and serialize its live stack and heap. On top of that foundation, ForkScript lets ordinary JavaScript pause mid-function, swap capabilities through algebraic effect handlers, and resume the same paused moment down multiple isolated branches — with differential parity across its **TypeScript** and **pure Rust** engines.

---

## See it in 30 seconds: fork an agent mid-loop

An agent diagnoses a bug once, then tries two fixes and two test strategies inside a single loop. Ordinarily you would split `fixBug` into explicit phases, manually clone `repo` before every branch, and thread a budget across calls. Here `runtime.run(fn, input)` serializes `fn`'s source into the VM sandbox (like Playwright's `page.evaluate`, with full editor types), pauses mid-loop at `Agent.choose(...)`, and forks that exact moment:

```ts
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()

const result = await runtime.run(({ Fx }, bug) => {
  const Agent = Fx.define<{
    diagnose(bug: string): { fixes: string[]; tests: string[] }
    choose(options: string[]): string
    spend(dollars: number): void
  }>("Agent")

  const fixBug = (bug: string) => {
    const repo = { "auth.ts": "login()" }
    const plan = Agent.diagnose(bug) // runs once, before any fork
    for (const choices of [plan.fixes, plan.tests]) {
      const patch = Agent.choose(choices) // forks here, mid-loop
      Agent.spend(1)
      repo["auth.ts"] += ` + ${patch}`
    }
    return repo["auth.ts"]
  }

  // Shared across branches; state created inside fixBug is isolated per branch
  const budget = Fx.shared(5)
  const diagnoseCalls = Fx.shared(0)

  const explore = Fx.collector(Agent, {
    diagnose: (_bug, k) => {
      diagnoseCalls.value += 1
      return k.resume({ fixes: ["null check", "rewrite"], tests: ["add test", "skip test"] })
    },
    choose: (options, k) => options.flatMap((option) => k.resume(option)),
    spend: (dollars, k) => {
      if (budget.value < dollars) {
        k.abort("out of budget") // unwinds branch; return empty
        return []
      }
      budget.value -= dollars
      return k.resume(undefined)
    },
  })

  return { fixes: Fx.use(explore).run(fixBug, bug), diagnoseCalls: diagnoseCalls.value }
}, "CVE-42")
// {
//   ok: true,
//   value: {
//     fixes: [
//       "login() + null check + add test",
//       "login() + null check + skip test",
//       "login() + rewrite + add test",
//     ],
//     diagnoseCalls: 1,
//   },
//   metadata: null,
// }
```

- **Mid-loop capture without restructuring.** `fixBug` stays one straight-line function; `Agent.diagnose` runs once (`diagnoseCalls: 1`), and each branch resumes from the suspended `Agent.choose(...)` call inside the loop.
- **Automatic per-branch state isolation.** Each branch mutates its own isolated `repo` with no manual cloning or undo code.
- **Shared cross-branch budget pruning.** `Fx.shared(5)` coordinates spend across branches; when the fourth path runs out, `k.abort(...)` prunes it without touching the three completed fixes.

---

## Install

```sh
# TypeScript / JavaScript (Node >= 24, Bun >= 1.4, or modern browsers; 1 dep: acorn)
npm install forkscript@0.3.0
bun add forkscript@0.3.0

# Optional: Effect TS host bridge (forkscript/effect)
npm install forkscript@0.3.0 effect

# Optional: typechecked .fork guest files (TypeScript 7.1)
npm install --save-dev @forkscript/content-mapper@0.3.0
```

```toml
# Pure Rust embeddable VM (no Node, Bun, or external JS engine; supports wasm32)
[dependencies]
forkscript = "0.3.0"
```

Both engines run JavaScript; the TypeScript engine also parses erasable TypeScript directly (including in browsers) while preserving source text for stack traces and `Function.prototype.toString`.

Both engines default to a maximum value depth of 256 at the host boundary. Set `limits.maxValueDepth` in TypeScript or `Limits::max_value_depth` in Rust to keep a smaller limit. See [upstream synchronization](docs/reference.md#upstream-synchronization) for the current engine revision and snapshot compatibility.

---

## Core primitives

Think of `try`/`catch`, except the handler also receives **`k`** — a first-class handle to "the rest of the computation starting right after the pause." Guest operations are declared with `Fx.define` and handled by stacking three kinds of handlers via `Fx.use(a).use(b).run(fn, ...args)`:

| Handler | Clause receives | Best for |
|---|---|---|
| `Fx.intercept` | `(args..., next)` | Mocks, logging, caching, rate limits — middleware that answers once |
| `Fx.collector` | `(args..., k)` | Branching down multiple answers (`k.resume(a)`, `k.resume(b)`) and collecting outcomes |
| `Fx.handler` | `(args..., k)` + `return`/`throw` | Full control over `k`: pausing, `k.toBytes()`, `k.abort()`, custom result shapes |

In both VMs, each resume also runs a copy of the handler’s pending async work. Use `await k.abort()` to finish cleanup in a discarded branch. See [pending work in a guest handler](docs/reference.md#pending-work-in-a-guest-handler).

### Swap capabilities like middleware (`Fx.intercept`)

For single-shot capabilities (mocks, virtual filesystems, logging, rate limits), `Fx.intercept` chains handlers without touching `k`:

```ts
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()

const result = await runtime.run(({ Fx }, city) => {
  const Weather = Fx.define<{
    tempC(city: string): number
  }>("Weather")

  const stubWeather = Fx.intercept(Weather, {
    tempC: (city) => (city === "Denver" ? 18 : 22),
  })

  const calls: string[] = []
  const logCalls = Fx.intercept(Weather, {
    tempC: (city, next) => {
      calls.push(city)
      return next(city)
    },
  })

  const toFahrenheit = (city: string) => (Weather.tempC(city) * 9) / 5 + 32

  // Last .use(...) is innermost: logCalls sees the call first and passes it out to stubWeather
  const fahrenheit = Fx.use(stubWeather).use(logCalls).run(toFahrenheit, city)
  return { fahrenheit, calls }
}, "Denver")
// { ok: true, value: { fahrenheit: 64.4, calls: ["Denver"] }, metadata: null }
```

### Pause to portable bytes, resume later on another server

A server-side `Host.fx` handler catches an unhandled guest effect, seals `k.toBytes()` into authenticated, encrypted bytes under your shared `continuationKey`, and stores them in Postgres, Redis, or a URL. Another worker resumes from that exact line later — even with different handlers:

```ts
import { ForkScript, Host } from "forkscript"

const continuationKey = crypto.getRandomValues(new Uint8Array(32))
let savedBytes: Uint8Array | undefined

// Worker A pauses at Approval.wait(...) and persists the sealed continuation bytes
const workerA = ForkScript.make({
  continuationKey,
  fx: () => ({
    "Approval.wait": Host.fx((request: { amount: number }, k) => {
      savedBytes = k.toBytes()
      return { status: "waiting", amount: request.amount }
    }),
  }),
})

const paused = await workerA.run(({ Fx }, order) => {
  const Approval = Fx.define<{
    wait(request: { amount: number }): boolean
  }>("Approval")
  const approved = Approval.wait({ amount: order.amount })
  return approved ? `charged ${order.amount} ${order.currency}` : "cancelled"
}, { amount: 250, currency: "USD" })
// { ok: true, value: { status: "waiting", amount: 250 }, metadata: null }

if (!savedBytes) throw new Error("Expected paused continuation")

// Worker B resumes later in another process with `true` as Approval.wait's return value
const workerB = ForkScript.make({ continuationKey })
const resumed = await workerB.resumeContinuation(savedBytes, true)
// { ok: true, value: "charged 250 USD", metadata: null }
```

<details>
<summary>Same pause and resume from a pure Rust host</summary>

```rust
use forkscript::{HostEffect, HostValue, Runtime};
use std::sync::{Arc, Mutex};

let key = [7u8; 32]; // shared 32-byte secret key
let saved = Arc::new(Mutex::new(None::<Vec<u8>>));
let slot = saved.clone();
let worker_a = Runtime::make().continuation_key(key).fx(move |_| {
    let slot = slot.clone();
    [("Approval.wait", HostEffect::new(move |_amount, k, _| {
        *slot.lock().unwrap() = Some(k.to_bytes());
        Ok(HostValue::from("waiting"))
    }))]
});
worker_a.execute(r#"
    const Approval = Fx.define("Approval");
    return Approval.wait(250) ? "charged 250" : "cancelled";
"#);

let worker_b = Runtime::make().continuation_key(key);
let bytes = saved.lock().unwrap().take().unwrap();
let resumed = worker_b.resume_continuation(&bytes, true).unwrap(); // "charged 250"
```

</details>

*TypeScript continuation bytes resume in the TypeScript VM and Rust bytes in the Rust VM. Track resumed continuation IDs server-side if you expose tokens to clients — bytes are authenticated, not single-use.*

### Catch `async`/`await` race conditions deterministically (`Fx.explorePromises`)

`Fx.explorePromises(fn)` drains Promise jobs in enqueue order. For example, `Promise.race([Promise.resolve(1), Promise.resolve(2)])` always yields `1`. To model competing I/O completions, use `Fx.enqueueTask(label, callback)` from the guest. Once the microtasks drain, each queued callback can be the next arrival. The VM drains the resulting microtasks before selecting another arrival.

For a stress test, `order: "adversarial"` also tries running later jobs first. This can expose dependence on timing, including outcomes JavaScript's FIFO queue rules out.

```ts
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()

const result = await runtime.run(({ Fx }) => {
  const runs = Fx.explorePromises(async () => {
    const account = { balance: 100 }
    async function deposit(amount: number) {
      await Promise.resolve()
      const current = account.balance
      await Promise.resolve()
      account.balance = current + amount
    }
    await Promise.all([deposit(10), deposit(25)])
    return account.balance
  }, { order: "adversarial" })
  return {
    interleavings: runs.length,
    balances: [...new Set(runs.map((run) => run.value))].sort((a, b) => a - b),
  }
})
// { ok: true, value: { interleavings: 20, balances: [110, 125, 135] }, metadata: null }
```

The adversarial search tries 20 schedules. FIFO alone already catches a lost update here, returning `125` because both deposits read `100` before either writes. Use `Fx.explorePromisesReport(fn, { trace: true })` for the job indices and source locations, plus a truncation flag. If a schedule rejects, the report sets `outcome.rejected` to `true` and stores the reason in `outcome.value`. The report handles that rejection. Unrelated rejections still produce warnings, including those left unhandled inside a schedule. A rejection shared by several schedules warns once if any copy remains unhandled. Pass `replay: outcome.schedule` with the same order to run a single path. See the [runtime reference](docs/reference.md#promise-schedules-and-replay) for replay settings and limits.

---

## Live demos at [forkscript.com](https://forkscript.com)

Every demo executes real ForkScript bytecode client-side in Web Workers:

- **[Eurorack Patchbay](https://forkscript.com/)** — wire `Branch All`, `Budget Cap`, `Monte Carlo`, and `Trace` handlers live onto one unchanged loop.
- **[ForkRace](https://forkscript.com/forkrace/)** — explore every legal `async`/`await` interleaving on four pull requests to expose race bugs.
- **[ForkFlow](https://forkscript.com/forkflow/)** — pause TypeScript workflows for human approval, fork branches without replaying intake, and freeze state into a URL.
- **[ForkCheck](https://forkscript.com/forkcheck/web/)** — deterministic concurrency and fault-injection model checker finding minimal BFS counterexamples.

See all 10 live apps (including **ForkDeck**, **ForkProb**, **ForkGame**, **ForkGen**, **ForkStory**, **ForkParse**, and **ForkSim**) at [forkscript.com](https://forkscript.com) or in [sbking/forkscript-website](https://github.com/sbking/forkscript-website).

---

## Where ForkScript fits (and where it doesn't)

- **Good fits:** sandboxed AI agent tool scripts that pause for human approval or branch across candidate plans; tree search and rollouts that rewind mutable state without clone boilerplate; durable multi-step or multi-tab web flows written as straight-line code; deterministic tests of state machines and async race conditions.
- **Not a fit:** ForkScript is a confined bytecode interpreter, not a JIT engine like V8, so it is not meant for CPU-heavy compute. It preserves PsychoScript's sandbox guarantees — per-run prototypes, no `eval`, no npm package loading, and no ambient I/O (`fetch`, `fs`, timers) — so guest code reaches the outside world strictly through `globals` and `fx`.

---

## Performance snapshot

Measured on Apple Silicon macOS (Rust `--release`, TypeScript on Bun) against upstream PsychoScript. The effect rows were measured on 0.2.0. In 0.3.0, most programs that use effects run 9–30% slower on the TypeScript VM and within 9% on the Rust VM. See the [changelog](CHANGELOG.md#performance) for the exceptions.

| Workload | Rust VM (`--release`) | TypeScript VM (Bun) |
|---|---:|---:|
| Baseline (programs without effects) | **1.3% faster** (noise) | **1.7% faster** (noise) |
| One-shot `perform` / `resume` (`{ oneShot: true }`) | **2.23M ops/s** | **740K ops/s** |
| Multi-shot `perform` / `resume` | **1.48M ops/s** | **627K ops/s** |
| 64 isolated branches (outer catalog + small branch state) | **0.21 ms** (17.9× vs `structuredClone`) | *Rust benchmark only* |
| Guest `toBytes` + `fromBytes` + `resume` (small frame) | **54 µs** (`921 B`) | **189 µs** (`2,860 B`) |

Programs without effects showed no measurable baseline slowdown; the Rust VM initializes `Fx` lazily and stores world tags beside its GC write barrier without widening values. See [full benchmark tables, baseline commit, and methodology](docs/reference.md#benchmarks).

---

## Effect TS host bridge

Base `forkscript` has **zero** dependency on `effect`. If you use [Effect](https://effect.website) as your host control plane, [`forkscript/effect`](src/effect) lets `Host.fn` and `Host.fx` return `Effect<A, E, R>`, flows service requirements into `Runtime<R>`, suspends guest calls transparently until the `Effect` settles (no `Promise` or `async`/`await` needed in guest code), and cancels in-flight host work on fiber interruption:

```ts
import { Context, Effect } from "effect"
import { ForkScript, Host } from "forkscript/effect"

class Prices extends Context.Service<Prices, { readonly of: (sku: string) => Effect.Effect<number> }>()("Prices") {}

const runtime = ForkScript.make({
  globals: () => ({
    price: Host.fn(([sku]: ReadonlyArray<string>) => Effect.flatMap(Prices, (prices) => prices.of(sku))),
  }),
})

declare const price: (sku: string) => number

const total = runtime.run((_fx, skus) => {
  let sum = 0
  for (const sku of skus) sum += price(sku)
  return sum
}, ["apple", "pear"]) // Effect<Result, never, Prices>

const program = Effect.provideService(total, Prices, {
  of: (sku) => Effect.succeed(sku === "apple" ? 10 : 20),
})
const result = await Effect.runPromise(program)
// { ok: true, value: 30, metadata: null }
```

---

## Standalone guest files and sessions

<details>
<summary><strong>Keep guest code in its own <code>.ts</code> files (or typechecked <code>.fork</code> files with TypeScript 7.1)</strong></summary>

For guest scripts stored on disk or in a database, give them their own `tsconfig.json` with `"moduleDetection": "force"` and add `/// <reference types="forkscript/globals" />` so guest globals stay out of your host project:

```ts
// guests/coupons.ts
/// <reference types="forkscript/globals" />

declare const coupons: string[] // bound by the host when it runs this file

const Branch = Fx.define<{
  choose<T>(options: T[]): T
}>("Branch")

const tryEach = Fx.collector(Branch, {
  choose: (options, k) => options.flatMap((option) => k.resume(option)),
})

const totals = Fx.use(tryEach).run(() => {
  const cart = { total: 100 }
  const coupon = Branch.choose(coupons)
  if (coupon === "SAVE20") cart.total -= 20
  else cart.total /= 2
  return { coupon, total: cart.total }
})

totals // last expression is the program's result
```

```ts
import { readFile } from "node:fs/promises"
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()
const source = await readFile(new URL("./guests/coupons.ts", import.meta.url), "utf8")

const result = await runtime.execute(source, { bindings: { coupons: ["SAVE20", "HALF_OFF"] } })
// {
//   ok: true,
//   value: [
//     { coupon: "SAVE20", total: 80 },
//     { coupon: "HALF_OFF", total: 50 },
//   ],
//   metadata: null,
// }
```

With [`@forkscript/content-mapper`](packages/content-mapper/README.md) and TypeScript 7.1, guest programs can live in **`.fork`** files with zero global leakage, compile-time errors on forbidden host globals (`fetch`, `process`, `eval`), top-level `return`/`await`, and typed `ForkProgram<T>` default exports (`bun`, `node`, and `vite` loaders included).

</details>

<details>
<summary><strong>Persistent sessions (<code>runtime.experimental.session</code>)</strong></summary>

Run a sequence of cells that share top-level bindings and move saved idle sessions across instances of the same build:

```ts
import { ForkScript, toBytes } from "forkscript"

const runtime = ForkScript.make()
const session = runtime.experimental.session()
const first = await session.eval("let counter: number = 40")
if (!first.ok) throw new Error(first.error.message)
const restored = runtime.experimental.restore(toBytes(session.save()))
const next = await restored.eval("counter += 2")
// { ok: true, value: 42, metadata: null }
```

</details>

---

## Documentation & runnable examples

- **[Runtime & Host API Reference](docs/reference.md)** — `Host.fn`, `Host.durableFn`, `Host.observe`, `translate`, `Script` compilation & reuse, confinement limits, resource guards, and full benchmarks.
- **[Effect TS Host Bridge (`src/effect`)](src/effect)** — `Host.fn` and `Host.fx` returning `Effect<A, E, R>`, typed `Runtime<R>` service requirements, and cancellation on fiber interruption.
- **[Pure Rust VM (`rust/README.md`)](rust/README.md)** — zero-copy `HostCtx`, `LiveSession`, precompiled modules, `wasm32`, `Limits::max_heap_bytes`, and `Clock::ThreadCpu`.
- **[`.fork` Content Mapper (`packages/content-mapper/README.md`)](packages/content-mapper/README.md)** — TypeScript 7.1 `.fork` files and Bun/Node/Vite loaders.
- **[Language & Built-in Support (`interpreter-support.md`)](interpreter-support.md)** — full ECMAScript and Web built-in support matrix.
- **[End-to-End Examples (`examples/`)](examples/)** — run all four against the real VM with `bun run examples/verify.ts`:
  - [`01-durable-branching-agent.ts`](examples/01-durable-branching-agent.ts) — branching agent with isolated workspace overlays, shared budget, and hot-swapped handlers
  - [`02-deterministic-fault-simulation.ts`](examples/02-deterministic-fault-simulation.ts) — exhaustive `async`/`await` interleaving and deterministic fault injection
  - [`03-seaside-multitab-flow.ts`](examples/03-seaside-multitab-flow.ts) — multi-tab checkout flow with working back button via portable continuation tokens
  - [`04-smc-probabilistic-and-sandbox.ts`](examples/04-smc-probabilistic-and-sandbox.ts) — sequential Monte Carlo particle filtering and unforgeable lexical capability sandboxes

---

## Attribution & License

Built by [@sbkingio](https://x.com/sbkingio). ForkScript is an independent fork of [PsychoScript](https://github.com/anomalyco/psychoscript), licensed under the [MIT License](LICENSE).
