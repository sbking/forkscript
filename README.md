# ForkScript

**Save-scum your JavaScript.**

ForkScript is a sandboxed JavaScript/TypeScript VM (implemented in both **TypeScript** and **pure Rust**) that lets you treat a running program like a video-game save file:

- **Pause a function mid-execution** — save its live local variables, call stack, and loops into a few KB of encrypted bytes (~1 KB in Rust), store it in Postgres or a URL, and wake it up days later on another server.
- **Fork a paused moment into multiple isolated worlds** — resume the exact same line of code several times with different answers, automatically isolating every mutated object, array, and variable per branch, and keep the timeline that wins.
- **Abort branches cleanly** — kill a branch you don't want and automatically run its `try`/`finally` cleanup blocks (while skipping `catch` so untrusted code can't swallow cancellation).
- **Find async race conditions deterministically** — run normal `async`/`await` + `Promise.all` code and let ForkScript fork at every `await` to explore every possible interleaving.

Guest code is **100% standard TypeScript** — ordinary functions, loops, `try`/`finally`, and `async`/`await`, with zero custom syntax and **zero runtime overhead** on normal JavaScript (`-1.31%` Rust / `-1.69%` TS vs upstream).

Built as a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), keeping its strict sandbox guarantees (no ambient I/O, no `eval`, no prototype mutation) and verified across a shared 32-case TS ↔ Rust differential test suite.

---

## Install

```sh
# TypeScript / JavaScript (Node >= 24 or Bun >= 1.4, zero dependencies)
npm install forkscript@alpha
bun add forkscript@alpha

# Optional Effect TS host bridge (forkscript/effect)
npm install forkscript@alpha effect
```

```toml
# Pure Rust embeddable VM (no Node, Bun, or external JS engine)
[dependencies]
forkscript = "0.1.0-alpha.1"
```

---

## How it works (in 30 seconds)

Think of **`try / catch`**, except the `catch` handler gets a button called **`k`** (*"the rest of the function starting right after the pause"*):

1. Code inside a sandboxed script calls an effect (like `Search.choose(["a", "b"])` or `Effect.perform("WaitForApproval", draft)`).
2. Execution pauses on that exact line and jumps out to whoever is handling it — either a handler pipeline inside the script (`Handlers.use(...)`) or a handler in your Node/Rust server (`Host.effect(...)`).
3. That handler receives **`k`** and decides what happens next:
   - Call **`k.resume(answer)`** once to hand back a value and keep going.
   - Call **`k.resume(a)`**, then **`k.resume(b)`** on the *same* `k` to fork that paused moment into independent, isolated timelines.
   - Call **`k.abort(reason)`** to discard the paused branch and run its `finally` cleanup hooks.
   - Call **`k.toBytes()`** to freeze `k` into encrypted bytes, save it to disk/DB/URL, and call `runtime.resumeContinuation(bytes, answer)` later on another machine.

---

## Quick Tour (100% Valid TypeScript)

ForkScript ships a flat, composable TypeScript SDK (`defineEffect`, `Effect.intercept`, `Effect.collector`, `Effect.handler`, `Handlers.use`) so you never have to write nested callback pyramids.

The examples write guest code inline with **`runtime.run(fn, input)`**. It works like Playwright's `page.evaluate`: ForkScript takes the function's source and runs it inside the sandbox, so your editor highlights, autocompletes, and typechecks it like the rest of your code. The function gets the guest built-ins as its first argument and your `input` (any JSON value) as its second. For guest code kept in files or a database, see [section 5](#5-keep-guest-code-in-its-own-file).

### 1. Fork a running function into isolated worlds

Define what operations your code can ask for with `defineEffect`, attach a handler with `Effect.collector`, and run your function through `Handlers.use(...).run(...)`:

```ts
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()

const result = await runtime.run(({ defineEffect, returns, Effect, Handlers }, coupons) => {
  const Branch = defineEffect("Branch", {
    choose: <T>(options: T[]) => returns<T>(),
    prune: (reason: string) => returns<never>(),
  })

  // Handler: try every option by resuming the SAME paused continuation k
  const exploreAll = Effect.collector(Branch, {
    choose(options, k) {
      return options.flatMap((opt) => k.resume(opt))
    },
    prune(reason, k) {
      k.abort(reason) // runs finally blocks, skips catch
      return []
    },
  })

  // Shared across all branches; ordinary objects like cart stay isolated per branch
  const pruned = Effect.shared(0)

  const outcomes = Handlers.use(exploreAll).run(() => {
    const cart = { total: 100 }
    const coupon = Branch.choose(coupons)

    try {
      if (coupon === "SAVE20") cart.total -= 20
      if (coupon === "HALF_OFF") cart.total /= 2
      if (coupon === "EXPIRED") Branch.prune("expired coupon")
      return { coupon, total: cart.total }
    } finally {
      if (coupon === "EXPIRED") pruned.value += 1
    }
  })

  return { outcomes, pruned: pruned.value }
}, ["SAVE20", "HALF_OFF", "EXPIRED"])
// {
//   ok: true,
//   value: {
//     outcomes: [
//       { coupon: "SAVE20", total: 80 },
//       { coupon: "HALF_OFF", total: 50 },
//     ],
//     pruned: 1,
//   },
//   metadata: null,
// }
```

Notice what happened automatically:
- `cart` was mutated to `80` in branch 1, yet branch 2 still started from a clean `cart.total === 100`.
- Branch 3 called `Branch.prune(...)`, which called `k.abort(...)` and still ran the `finally` block (`pruned.value += 1`).

Only the function's source goes into the sandbox, not its surroundings. If it names a variable from your host code, that's a `ReferenceError` inside the VM, so pass data in as `input` and give it host capabilities through `globals` or `effects` (as in section 3). `runtime.run` rejects functions it can't send as source: bound and native functions, object methods, and classes. One Bun quirk: Bun's transpiler can inline a `const` string or number from the surrounding function into the source it hands over, so don't count on that either way.

### 2. Stack middleware without ever touching `k` (`Effect.intercept` + `Handlers.use`)

For ordinary capabilities (mocks, caching, rate limits, virtual filesystems, logging), use `Effect.intercept` — it receives `(args..., next)` like middleware and never exposes `k`:

```ts
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()

const result = await runtime.run(({ defineEffect, returns, Effect, Handlers }, city) => {
  const Weather = defineEffect("Weather", {
    tempC: (city: string) => returns<number>(),
  })

  const stubWeather = Effect.intercept(Weather, {
    tempC: (city) => (city === "Denver" ? 18 : 22),
  })

  const withFahrenheit = (city: string) => (Weather.tempC(city) * 9) / 5 + 32

  return Handlers.use(stubWeather).run(withFahrenheit, city)
}, "Denver")
// { ok: true, value: 64.4, metadata: null }
```

Compose any number of handlers flatly with `Handlers.use(a).use(b).run(fn, ...args)` (or `Handlers.provide("llm", liveLLM).runWith(fn, ...args)` when you want `tsc` to verify at compile time that every required capability is provided).

### 3. Pause to encrypted bytes, resume days later on another server

Register a `Host.effect` handler on your server to catch a guest pause, serialize `k.toBytes()` to Postgres/Redis/URL, and resume it later on a completely different worker (even with swapped handlers or in Rust):

```ts
import { ForkScript, Host } from "forkscript"

const secretKey = crypto.getRandomValues(new Uint8Array(32))
let savedBytes: Uint8Array | undefined

// Worker A: script pauses mid-function; server saves encrypted bytes and exits
const workerA = ForkScript.make({
  continuationKey: secretKey,
  effects: () => ({
    WaitForApproval: Host.effect((draft, k) => {
      savedBytes = k.toBytes()
      return { status: "waiting" }
    }),
  }),
})

const paused = await workerA.run(({ Effect }, draft) => {
  const approved = Effect.perform<boolean>("WaitForApproval", draft)
  return approved ? `charged ${draft.amount}` : "cancelled"
}, { amount: 250, currency: "USD" })
// { ok: true, value: { status: "waiting" }, metadata: null }

// Worker B (days later, different process): authenticate bytes and resume right after the pause
const workerB = ForkScript.make({
  continuationKey: secretKey,
  effects: () => ({
    WaitForApproval: Host.fn(() => true),
  }),
})

const resumed = await workerB.resumeContinuation(savedBytes!, true)
// { ok: true, value: "charged 250", metadata: null }
```

### 4. Catch async race conditions deterministically (`Effect.explorePromises`)

Wrap normal `async`/`await` + `Promise.all` code in `Effect.explorePromises` to trap every microtask in a delimited sub-scheduler and explore every possible scheduling interleaving:

```ts
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()

const result = await runtime.run(({ Effect }) => {
  const runs = Effect.explorePromises(async () => {
    const account = { balance: 100 }
    async function deposit(amount: number) {
      await Promise.resolve()
      const current = account.balance
      await Promise.resolve()
      account.balance = current + amount
    }
    await Promise.all([deposit(10), deposit(25)])
    return account.balance
  })
  return {
    interleavings: runs.length,
    balances: [...new Set(runs.map((run) => run.value))].sort((a, b) => a - b),
  }
})
// { ok: true, value: { interleavings: 20, balances: [110, 125, 135] }, metadata: null }
```

All 20 interleavings run, and two of the three final balances (110 and 125) are lost updates: one deposit read the balance before the other wrote it.

### 5. Keep guest code in its own file

When guest code lives on disk or in a database, write it as a plain `.ts` program and opt into the guest built-ins' types with one reference line. Only files that carry the line see `Effect`, `Handlers`, and the rest as globals, so host files that `import { Effect } from "effect"` stay untouched:

```ts
// guests/coupons.ts
/// <reference types="forkscript/globals" />

declare const coupons: string[] // bound by the host when it runs this file

const Branch = defineEffect("Branch", {
  choose: <T>(options: T[]) => returns<T>(),
})

const tryEach = Effect.collector(Branch, {
  choose: (options, k) => options.flatMap((option) => k.resume(option)),
})

const totals = Handlers.use(tryEach).run(() => {
  const coupon = Branch.choose(coupons)
  return { coupon, total: coupon === "SAVE20" ? 80 : 50 }
})

totals // the program's result: its last expression, as in a REPL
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

A program's result is its top-level `return` or, failing that, its last expression. TypeScript doesn't allow a `return` outside a function, so a guest file ends with the expression instead (or puts `// @ts-expect-error` above its `return`). `ForkScript.make()` strips the types before running; with `Runtime.make`, pass `typescript: true`. TypeScript treats a file with only a reference line as a script, so its top-level names are shared with other script files in the same project; give each guest file its own scope with `"moduleDetection": "force"` in the guests' `tsconfig.json`.

---

## Optional Effect TS Host Bridge (`forkscript/effect`)

Base `forkscript` has **zero** dependency on `effect`. If you use [Effect](https://effect.website) as your host control plane, import from `forkscript/effect`:
- `Host.effect` handlers return `Effect<A, E, R>`, and service requirements flow into `Runtime<R>`.
- `HostContinuation` methods (`resume`, `throw`, `abort`) return native `Effect`s wired to the resuming fiber's context and abort signal.
- Fiber interruption cancels in-flight VM host work cleanly.
- `runtime.run(fn, input)` returns an `Effect` that needs the services the runtime's host functions use.

```ts
import { Context, Effect } from "effect"
import { ForkScript, Host } from "forkscript/effect"

class Prices extends Context.Service<Prices, { readonly of: (sku: string) => number }>()("Prices") {}

const runtime = ForkScript.make({
  globals: () => ({
    price: Host.fn(([sku]: ReadonlyArray<string>) => Effect.map(Prices, (prices) => prices.of(sku))),
  }),
})

// What the host global looks like from inside the VM.
declare const price: (sku: string) => Promise<number>

const total = runtime.run(async (_fx, skus) => {
  let sum = 0
  for (const sku of skus) sum += await price(sku)
  return sum
}, ["apple", "pear"]) // Effect<Result, never, Prices>

const result = await Effect.runPromise(
  Effect.provideService(total, Prices, { of: (sku) => (sku === "apple" ? 10 : 20) }),
)
// { ok: true, value: 30, metadata: null }
```

---

## Under the Hood: Encrypted Continuations & Security

### Authenticated Portable Continuations (`FRKSEAL1`)
Both guest continuations (`k.toBytes()` / `Continuation.fromBytes(bytes)`) and host continuations (`k.toBytes()` / `runtime.resumeContinuation(bytes, value)`) are wrapped in a zero-dependency synchronous Encrypt-then-MAC envelope (`FRKSEAL1`):
- Domain-separated encryption and MAC keys derived from `continuationKey` (ephemeral CSPRNG key per runtime by default; pass a shared 32-byte key for cross-process migration).
- 16-byte CSPRNG nonce, SHA-256-CTR encryption, constant-time HMAC-SHA256 verification over header + domain + nonce + ciphertext, and private byte-copying before verification.
- Atomic staged decode before committing to live VM worlds, schedulers, or promise tables.
- `ResourceGuard` hooks (`Effect.guard({ allowSerialize, oneShotOnly, onFork, onSuspend, onAbort })`) run before sealing, forking, or aborting so non-serializable handles fail cleanly or dehydrate first.

### Sandbox Confinement & Limits
ForkScript inherits PsychoScript's strict confinement model:
- **No ambient I/O:** No `fetch`, `fs`, `process`, timers, or host globals — guest code only sees capabilities passed explicitly in `globals` or `effects`.
- **No dynamic code or prototype mutation:** Strict mode only; no `eval`, `Function`, `with`, `Object.setPrototypeOf`, `__proto__`, `Proxy`, or `Reflect`.
- **Unforgeable lexical capabilities:** `Effect.op("Name")` (and `defineEffect(..., { lexical: true })`) creates lexical capabilities that cannot be intercepted by string name or wildcard handlers.
- **Resource bounds:** `limits.timeoutMs`, `limits.maxOutputBytes`, plus Rust-specific `Limits::max_heap_bytes`, `Clock::ThreadCpu`, `Limits::slice_ms`, and `Limits::max_value_depth`. See [`rust/README.md`](rust/README.md) and [`interpreter-support.md`](interpreter-support.md).

---

## Benchmarks

Measured on Apple Silicon macOS (`--release` with thin LTO for Rust; Bun for TypeScript), comparing ForkScript against the upstream PsychoScript baseline (`abd7ad3`):

### Zero-Tax Proof (Non-Effect JavaScript)

| Implementation | Benchmark Suite | Geomean Wall-Clock Delta | Geomean Retired-Instructions Delta |
|---|---|---:|---:|
| **Rust VM (`--release`)** | 16 PsychoScript workloads (numeric loops, fib, array callbacks, promise/tool fan-out, JSON, generators, Map/Set, typed arrays) | **`-1.31%`** | **`-0.21%`** |
| **TypeScript VM (Bun)** | 14 PsychoScript workloads | **`-1.69%`** | — |

Non-effect JavaScript pays zero overhead: `Effect` globals initialize lazily on first touch, `vm.handlerDepth === 0` short-circuits async handler capture in O(1), and the Rust VM packs the active world tag beside a single-byte merged GC + copy-on-write trail barrier while keeping `Kind` at 32 bytes.

### Effects, Isolated Worlds & Serialization

| Benchmark | Rust VM (`--release`) | TypeScript VM (Bun) |
|---|---:|---:|
| One-shot `perform` / `resume` (`{ oneShot: true }`) | **2.23M ops/s** (`448 ns/op`) | **740K ops/s** (`1.4 µs/op`) |
| Multi-shot default `perform` / `resume` | **1.48M ops/s** (`677 ns/op`) | **627K ops/s** (`1.6 µs/op`) |
| Level 1 `Effect.intercept` | **1.11M ops/s** (`901 ns/op`) | — |
| Isolated transactional worlds (`200-obj` graph, 64 leaves) | **2.84 ms** (**1.32× faster** than `structuredClone` at `3.76 ms`) | **13.07 ms** |
| Outer-world shared catalog + local transactional world (64 leaves) | **0.21 ms** (**17.9× faster** than `structuredClone`) | — |
| Guest `toBytes` + `fromBytes` + `resume` (small frame) | **54 µs/rt** (`921 B`) | **189 µs/rt** (`2,860 B`, bundles bytecode) |
| Guest `toBytes` + `fromBytes` + `resume` (100-obj state) | **318 µs/rt** (`6,202 B`) | — |
| Host cross-runtime `pause -> to_bytes -> resume_continuation` | **391 µs/rt** (`1,896 B`) | — |

---

## Runnable Flagship Demos

Run all four TypeScript demos against the real VM with `bun run examples/verify.ts`:

- [`examples/01-durable-branching-agent.ts`](examples/01-durable-branching-agent.ts) — Branching AI agent with isolated overlay workspaces, shared dollar budget, `k.abort()` lock cleanup, encrypted cross-runtime pause/resume with tamper rejection, and a `forkscript/effect` `Layer` variant.
- [`examples/02-deterministic-fault-simulation.ts`](examples/02-deterministic-fault-simulation.ts) — Exhaustive interleaving exploration and deterministic multi-shot fault injection over `async`/`await` + `Promise.all`.
- [`examples/03-seaside-multitab-flow.ts`](examples/03-seaside-multitab-flow.ts) — Multi-tab / back-button checkout flow written as straight-line code backed by portable continuation tokens.
- [`examples/04-smc-probabilistic-and-sandbox.ts`](examples/04-smc-probabilistic-and-sandbox.ts) — Sequential Monte Carlo particle filtering (`k.clone()` / `k.abort()`) and attenuated lexical capability sandboxes (`{ lexical: true }`, `oneShotOnly` `ResourceGuard`).

---

## Attribution & License

ForkScript is a fork of [PsychoScript](https://github.com/anomalyco/psychoscript) by [Anomaly](https://anoma.ly), licensed under the [MIT License](LICENSE).
