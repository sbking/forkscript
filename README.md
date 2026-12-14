# ForkScript

ForkScript is an independent, MIT-licensed fork of [PsychoScript](https://github.com/anomalyco/psychoscript) that adds algebraic effects and multi-shot branching to its confined JavaScript bytecode VM, across both the **TypeScript** and **pure Rust** implementations.

**Interactive showcase:** [forkscript.dev](https://forkscript.dev) — a live 3D Eurorack effect patchbay and 10 browser apps ([source](https://github.com/sbking/forkscript-website)).

Upstream PsychoScript already pauses a running program and serializes its stack and heap. On top of that foundation, ForkScript lets ordinary JavaScript pause mid-function, swap capabilities through algebraic effect handlers, and branch down multiple isolated paths:

- **Swappable algebraic effect handlers:** declare typed operations with `Fx.define` and layer middleware (`Fx.intercept`), branch collectors (`Fx.collector`), custom handlers (`Fx.handler`), or server-side host handlers (`Host.fx`) without changing guest code.
- **Multi-shot branching with isolated state:** resume the same paused continuation multiple times with different answers. Each branch mutates its own copy-on-write copy of objects created inside the active handler — no manual cloning or undo code — while explicit `Fx.shared` cells let branches coordinate counters or budgets on purpose.
- **Deterministic `async`/`await` race exploration:** run ordinary `async`/`await` and `Promise.all` code across promise scheduling orders up to a configurable branch budget (`Fx.explorePromises`, `Fx.explorePromisesReport`).
- **Portable continuations:** serialize a captured continuation into bytes (`k.toBytes()`), store it in Postgres or a URL, and resume it later on another worker — even with different host handlers.

Both engines run JavaScript. The TypeScript engine also parses erasable TypeScript directly, including in browsers. It keeps the original source text for stack traces and `Function.prototype.toString`. The two engines share 49 effects programs with fixed expected results, alongside the language conformance recordings.

### Where ForkScript fits (and where it doesn't)

- **Good fits:** sandboxed tool scripts for AI agents that pause for human approval or branch across candidate actions; tree search and rollouts that rewind mutable state; multi-step, multi-tab web flows written as straight-line code; deterministic tests of state machines and async interleavings.
- **Not a fit:** ForkScript is a confined bytecode interpreter, not a JIT engine like V8, so it isn't meant for CPU-heavy compute. It keeps PsychoScript's sandbox guarantees — per-run prototypes, no `eval`, no npm package loading, and no ambient I/O (`fetch`, `fs`, timers) — so guest code reaches the outside world only through the functions and effects your host hands it.

---

## Install

```sh
# TypeScript / JavaScript (Node >= 24, Bun >= 1.4, or modern browsers; one dependency, acorn)
npm install forkscript@alpha
bun add forkscript@alpha

# Optional Effect TS host bridge (forkscript/effect)
npm install forkscript@alpha effect

# Optional: typechecked .fork guest files (TypeScript 7.1)
npm install --save-dev @forkscript/content-mapper@alpha
```

```toml
# Pure Rust embeddable VM (no Node, Bun, or external JS engine; supports wasm32)
[dependencies]
forkscript = "0.2.0-alpha.1"
```

---

## How it works (in 30 seconds)

Think of `try`/`catch`, except the handler also gets **`k`**, a handle on "the rest of the function, starting right after the pause":

1. Code inside a sandboxed script calls a declared effect (like `Agent.choose(["a", "b"])` or `Approval.wait(draft)`).
2. Execution pauses on that exact line and jumps out to whoever is handling it — either a handler pipeline inside the script (`Fx.use(...)`) or a handler in your Node, Bun, or Rust host (`Host.fx(...)`).
3. That handler receives **`k`** and decides what happens next:
   - Call **`k.resume(answer)`** once to hand back a value and keep going.
   - Call **`k.resume(a)`**, then **`k.resume(b)`** on the *same* `k` to fork that paused moment into independent, isolated timelines.
   - Call **`k.toBytes()`** to serialize `k`, save it to a database or URL, and call `runtime.resumeContinuation(bytes, answer)` later on another worker.
   - Call **`k.abort(reason)`** to discard a branch you no longer need.

---

## Quick tour

Every guest effect tool lives under the single **`Fx`** global (alongside **`Continuation`**). Guest code declares the operations it may ask for with `Fx.define`, and handlers answer them. ForkScript has three kinds of handler:

| Handler | Each clause receives | Use it for |
|---|---|---|
| `Fx.intercept` | the operation's arguments and `next`, like middleware | mocks, logging, caching, rate limits: anything that answers once |
| `Fx.collector` | the arguments and `k`; each finished branch comes back as a one-item array | trying several answers and collecting every outcome |
| `Fx.handler` | the arguments and `k`, plus optional `return` and `throw` clauses | full control: pausing, saving `k.toBytes()`, custom result shapes |

`Fx.use(a).use(b).run(fn, ...args)` (or `Fx.stack(a, b).run(fn, ...args)`) runs `fn` under a stack of them.

The examples write guest code inline with **`runtime.run(fn, input)`**. It works like Playwright's `page.evaluate`: ForkScript takes the function's source and runs it inside the sandbox, so your editor highlights, autocompletes, and typechecks it like the rest of your code. The function gets the guest built-ins (`{ Fx, Continuation }`) as its first argument and your `input` (any JSON value) as its second. For guest code kept in files or a database, see [section 5](#5-keep-guest-code-in-its-own-file), or [section 6](#6-write-guest-programs-as-fork-files-typescript-71) for `.fork` files.

### 1. Fork an agent mid-loop, without redoing its expensive first step

An agent diagnoses a bug once (an expensive model call), then makes two decisions in a loop, trying both options at each one. With `.map()` over every path you'd diagnose four times and rebuild the repo for each try. Here the loop pauses at `Agent.choose(...)` and the paused moment forks:

```ts
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()

const result = await runtime.run(({ Fx }, bug) => {
  const Agent = Fx.define<{
    diagnose(bug: string): { fixes: string[]; tests: string[] }
    choose(options: string[]): string
    spend(dollars: number): void
  }>("Agent")

  // Shared by every branch; everything fixBug creates is copied per branch
  const budget = Fx.shared(5)
  const diagnoseCalls = Fx.shared(0)

  const explore = Fx.collector(Agent, {
    diagnose: (_bug, k) => {
      diagnoseCalls.value += 1 // an expensive model call in real life
      return k.resume({ fixes: ["null check", "rewrite"], tests: ["add test", "skip test"] })
    },
    choose: (options, k) => options.flatMap((option) => k.resume(option)),
    spend: (dollars, k) => {
      if (budget.value < dollars) {
        k.abort("out of budget")
        return []
      }
      budget.value -= dollars
      return k.resume(undefined)
    },
  })

  const fixBug = (bug: string) => {
    const repo = { "auth.ts": "login()" }
    const history: string[] = []
    const plan = Agent.diagnose(bug) // runs once, before any fork
    for (let step = 0; step < 2; step++) {
      const patch = Agent.choose(step === 0 ? plan.fixes : plan.tests) // forks here, mid-loop
      Agent.spend(1)
      repo["auth.ts"] += ` + ${patch}`
      history.push(patch)
    }
    return `${repo["auth.ts"]} (${history.length} steps)`
  }

  return { fixes: Fx.use(explore).run(fixBug, bug), diagnoseCalls: diagnoseCalls.value }
}, "CVE-42")
// {
//   ok: true,
//   value: {
//     fixes: [
//       "login() + null check + add test (2 steps)",
//       "login() + null check + skip test (2 steps)",
//       "login() + rewrite + add test (2 steps)",
//     ],
//     diagnoseCalls: 1,
//   },
//   metadata: null,
// }
```

Three things happened that `.map()` can't do:
- `Agent.diagnose` ran **once** (`diagnoseCalls: 1`, not 4). Every branch forked from the moment after it, so they all share its answer.
- Each branch got its own copy-on-write copy of `repo` and `history`, even though the fork happened halfway through a `for` loop: every result shows exactly 2 steps and only its own patches.
- The `$5` budget is shared across branches via `Fx.shared`. The sixth step found it empty, so `spend` pruned that branch (`k.abort(...)` and `return []`) without affecting the three finished branches.

`Fx.collector` wraps each finished branch's return value in an array, so `k.resume(option)` returns the list of outcomes below that choice and `flatMap` joins them; a pruned branch answers `[]`. `result.value` is typed from the function's return: `result.ok && !result.valueTruncated && result.value.diagnoseCalls` is a `number` (`valueTruncated` is set when `limits.maxOutputBytes` cut the value short, leaving a string).

Only the function's source goes into the sandbox, not its surroundings. If it names a variable from your host code, that's a `ReferenceError` inside the VM, so pass data in as `input` and give it host capabilities through `globals` or `fx` (as in section 3). `runtime.run` rejects functions it can't send as source (bound and native functions, object methods, and classes) and input that isn't JSON (a `Date`, `Map`, class instance, or cycle), naming the path to the bad value. One Bun quirk: Bun's transpiler can inline a `const` string or number from the surrounding function into the source it hands over, so don't count on that either way.

### 2. Stack middleware without touching `k` (`Fx.intercept`)

For ordinary capabilities (mocks, caching, rate limits, virtual filesystems, logging), use `Fx.intercept`. Its clauses receive the operation's arguments plus `next`, which passes the call on to the next handler out:

```ts
import { ForkScript } from "forkscript"

const runtime = ForkScript.make()

const result = await runtime.run(({ Fx }, city) => {
  const Weather = Fx.define<{
    tempC(city: string): number
  }>("Weather")

  // Answers each call (a stub here; a real one could call an API through a host global)
  const stubWeather = Fx.intercept(Weather, {
    tempC: (city) => (city === "Denver" ? 18 : 22),
  })

  // Records each call, then hands it on unchanged
  const calls: string[] = []
  const logCalls = Fx.intercept(Weather, {
    tempC: (city, next) => {
      calls.push(city)
      return next(city)
    },
  })

  const toFahrenheit = (city: string) => (Weather.tempC(city) * 9) / 5 + 32

  // The last .use(...) is innermost: logCalls sees each call first, and next(city) passes it out to stubWeather
  const fahrenheit = Fx.use(stubWeather).use(logCalls).run(toFahrenheit, city)
  return { fahrenheit, calls }
}, "Denver")
// { ok: true, value: { fahrenheit: 64.4, calls: ["Denver"] }, metadata: null }
```

`Fx.provide("llm", liveLLM).runWith(fn, ...args)` does the same, but hands `fn` its capabilities as a first argument so `tsc` checks that every capability `fn` asks for has been provided. You can also bind a namespace's own name in the type (`Fx.define<Shape, "LLM">("LLM")`) and pass it directly through `Fx.use(liveLLM).runWith(({ LLM }) => ...)`.

### 3. Pause to portable bytes, resume later on another server

A `Host.fx` handler on your server catches an unhandled guest effect. It can serialize `k.toBytes()` to Postgres, Redis, or a URL, and another worker with the same key can resume it later, even with different handlers:

```ts
import { ForkScript, Host } from "forkscript"

// Every worker shares this secret 32-byte key
const continuationKey = crypto.getRandomValues(new Uint8Array(32))
let savedBytes: Uint8Array | undefined

// Worker A: the script pauses at Approval.wait(...); the server saves the bytes and answers for now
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

// Worker B, later in another process: the same key opens the bytes, and the script continues right after
// the pause, with `true` as Approval.wait's answer
const workerB = ForkScript.make({ continuationKey })
const resumed = await workerB.resumeContinuation(savedBytes, true)
// { ok: true, value: "charged 250 USD", metadata: null }
```

An `Fx.define<...>("Approval")` operation dispatches under the name `"Approval.wait"`, which the host matches in `fx`. Worker B needs the same host `globals` as worker A, but not the same `fx` handlers.

Continuation bytes are authenticated against your `continuationKey`, not single-use: anyone holding a copy can resume it again. If you put them in a URL, record each continuation as used (by an ID in your database, say) and refuse a second resume.

The Rust VM does the same from a Rust host. Each VM serializes its own internal state, so TypeScript bytes resume in the TypeScript VM and Rust bytes in the Rust VM. (For guest `k.toBytes()` inside a script, TypeScript bundles the bytecode units it needs, while Rust binds the program's SHA-256 and resumes only into the same program.)

```rust
use forkscript::{HostEffect, HostValue, Runtime};
use std::sync::{Arc, Mutex};

let key = [7u8; 32]; // every worker shares this secret key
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

### 4. Catch async race conditions deterministically (`Fx.explorePromises`)

Wrap normal `async`/`await` + `Promise.all` code in `Fx.explorePromises` to trap every microtask in a delimited sub-scheduler and explore every possible scheduling interleaving:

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
  })
  return {
    interleavings: runs.length,
    balances: [...new Set(runs.map((run) => run.value))].sort((a, b) => a - b),
  }
})
// { ok: true, value: { interleavings: 20, balances: [110, 125, 135] }, metadata: null }
```

All 20 interleavings run, and two of the three final balances (110 and 125) are lost updates: one deposit read the balance before the other wrote it.

Use `Fx.explorePromisesReport(fn, { maxBranches: 20 })` when you need to know whether a search finished. It returns `{ outcomes, truncated, exploredBranches, maxBranches }`. For this example a cap of 20 returns 20 outcomes and `truncated: false`; a cap of 19 returns the first 19 and `truncated: true`. The report takes a positive safe integer budget (default 1024), and `exploredBranches` counts schedules, not distinct balances.

### 5. Keep guest code in its own file

When guest code lives on disk or in a database, write it as a plain `.ts` program and add one reference line for the guest built-ins' types. That line works through `declare global`, which TypeScript applies to every file in the same program, not just the file that has the line. So give guest files their own folder and `tsconfig.json`, and keep that folder out of your host's `tsconfig.json`:

```jsonc
// guests/tsconfig.json
{
  "compilerOptions": {
    "strict": true,
    "noEmit": true,
    "target": "esnext",
    "module": "nodenext",
    "moduleDetection": "force"
  },
  "include": ["**/*.ts"]
}
```

Host files then never see a bare `Fx` (naming one without importing it is still an error), and `import { Effect } from "effect"` has no collision with guest globals. Guest code written inline with `runtime.run` needs none of this: it gets the built-ins from its first argument.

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

A program's result is its top-level `return` or, failing that, its last expression. TypeScript doesn't allow a `return` outside a function, so a guest file ends with the expression instead (or puts `// @ts-expect-error` above its `return`). `ForkScript.make()` parses and erases type-only syntax during compilation. (It wraps `Runtime.make()`, the lower-level constructor, which runs plain JavaScript unless you pass `typescript: true`.) TypeScript treats a file with only a reference line as a script, sharing its top-level names with the other guest files; `"moduleDetection": "force"` above gives each file its own scope.

### 6. Write guest programs as `.fork` files (TypeScript 7.1)

With [`@forkscript/content-mapper`](packages/content-mapper/README.md), a guest program can be a `.fork` file that TypeScript 7.1 checks like any other. The guest built-ins are in scope with no reference line and never reach your host files. A top-level `return` and `await` typecheck. A host global the VM doesn't have (`fetch`, `process`, `setTimeout`, `eval`, ...) is an error at its exact line and column. And importing the file gives a `ForkProgram<T>` typed by its top-level `return`:

```jsonc
// tsconfig.json: then typecheck with `tsc --runExternalCode`
{
  "compilerOptions": { "strict": true, "module": "nodenext", "noEmit": true },
  "contentMappers": [{ "package": "@forkscript/content-mapper", "extensions": [".fork"] }]
}
```

`import triage from "./triage.fork"` is then the program's source as a string, and `await runtime.execute(triage)` resolves with a `Result` whose `value` has the type of what `triage.fork` returns. At run time, a loader makes `.fork` imports work: `preload = ["@forkscript/content-mapper/bun"]` in `bunfig.toml` for Bun, `node --import @forkscript/content-mapper/node` for Node 24+, or the `@forkscript/content-mapper/vite` plugin. See [its README](packages/content-mapper/README.md) for the options, including a `globalsFile` that types your host globals in every `.fork` file.

---

## Optional Effect host bridge (`forkscript/effect`)

Base `forkscript` has **zero** dependency on `effect`. If you use [Effect](https://effect.website) as your host control plane, import from `forkscript/effect`:
- `Host.fx` handlers return `Effect<A, E, R>`, and service requirements flow into `Runtime<R>`.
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

## Host API, compilation, and runtime reuse

Beyond `Host.fx`, ForkScript exposes the host surface across both the Promise (`forkscript`) and Effect (`forkscript/effect`) APIs:

- **`Host.fn(f, options)` and `Host.durableFn({ start, wait, cancel, properties })`:** expose sync, async, sync-thenable, or suspend-surviving durable functions. For async `Host.fn`, `idempotent` can be `true` or a per-call predicate `idempotent: (args) => boolean` evaluated once when the call is queued (a throwing or non-`true` return marks that call non-idempotent). Pass `source` to preserve a wrapper's `name` and `length`, `properties` to attach own members, `constructible: true` for `new`, and `takesFunctions: true` / `snapshot: { encode, decode }` for host-returned callbacks.
- **`Host.observe(value, { before, after })`:** wraps a `Host.fn`, `Host.durableFn`, `Host.namespace`, or plain host function with `before` and `after` hooks (in both the Promise and Effect APIs). `before` runs before each call (failing stops the call); `after` fires once when the call finishes with `success`, `failure`, or `interrupted` — never on suspend. For durable functions, `before` runs once before `start` and `after` runs when `wait` finishes or `cancel` completes an abort. A sync host function with sync hooks stays synchronous in the Promise API.
- **`translate` boundary options:** pass `translate: { functions, promises }` to `Runtime.make` / `ForkScript.make` to control how guest functions and promises cross into host calls (including `Host.fx` arguments) and out in run results. By default both reject; `{ functions: "drop", promises: "await" }` omits functions and awaits promises, while `{ functions: "mark" }` substitutes `Host.functionMarker` wherever a guest function appeared so the host can detect it without calling it (markers cannot be passed back into the VM).
- **`runtime.compile(code)` and `Script`:** compiles a program once and returns `{ ok: true, value: script }` (or `{ ok: false, error }`). `script.code` is the source and `script.ast` is its shared ESTree syntax tree (matching `parseProgram`, read-only), so hosts that inspect a program before executing it parse only once. `runtime.execute()` and `runtime.program()` accept either `string` or `Script`.
- **Built-in reuse and process compile cache:** `Runtime.make` reuses untouched built-in object sets across runs (up to 8 idle sets per runtime, discarded if a run mutates a built-in, fails, suspends, resumes, or leaves host work pending; pass `reuse: false` to disable). Within each language mode, identical source texts up to 100,000 characters share a process-wide 64-entry parse/bytecode cache. `Runtime.make({ engine })` (`"jsc" | "v8" | "spidermonkey"`) optionally hints VM warm-up tuning (auto-detected by default).

---

## Persistent sessions

Use `runtime.experimental.session()` for a sequence of cells that share top-level bindings. A saved idle session can move to another instance of the same build.

```ts
import { Runtime, toBytes } from "forkscript"

const runtime = Runtime.make({ typescript: true })
const session = runtime.experimental.session()
const first = await session.eval("let counter: number = 40")
if (!first.ok) throw new Error(first.error.message)
const restored = runtime.experimental.restore(toBytes(session.save()))
const next = await restored.eval("counter += 2")
// { ok: true, value: 42, metadata: null }
```

For in-flight cells, use `session.suspend()` and `runtime.experimental.resume(state)`. Resume each program once. A session store can unload cold bindings and load them on first access. Guest handlers and tail host effects work in cells. Full `Host.fx` capture is refused because capturing the VM would also take ownership of sibling cells.

`Runtime.make()` defaults to JavaScript. The SDK and the `ForkScript.make()` convenience in the Effect adapter default to erasable TypeScript. An explicit `typescript` option selects the mode for a string. A compiled `Script` keeps its own mode across runs and restores. Type annotations, interfaces and `satisfies` are erased without type checking. Enums, parameter properties and other syntax that needs runtime lowering are rejected. Use the content mapper or `tsc` for static checking.

## Runtime guarantees and sharp edges

- **What each branch gets its own copy of.** When a handler resumes `k` more than once, every object created inside the handled function is isolated per branch: plain objects, arrays, `Map`, `Set`, `Date`, `ArrayBuffer`, `DataView`, typed arrays, class instances, and the variables closures capture. Two kinds of state are shared on purpose: `Fx.shared` cells, and objects created outside the handled function (like `calls` in example 2). Nothing outside the VM is rolled back either: a host function's side effects happen once per call, in whichever branch made it.
- **Results, not exceptions.** A run resolves with `{ ok: true, value, metadata }` or `{ ok: false, error: { kind, message, location?, suggestions? } }`. An uncaught guest exception is a failed result, not a rejected promise. Failure messages format like Node uncaught errors (`name: message` followed by the guest stack, including `at async` frames), with `location` on the innermost frame. `metadata` is whatever the run's host functions recorded on it (`null` if none did).
- **Where it runs.** The TypeScript VM is plain JavaScript and runs on Node >= 24, Bun >= 1.4, and modern browsers (Chrome/Edge >= 140, Firefox >= 134, Safari >= 18.2; `Math.sumPrecise` requires Chrome 147, Firefox 137, or Safari 26.2). Browser execution requires a secure context (HTTPS or `localhost`) for `crypto.randomUUID`. The guest `Buffer` API requires a host with `Buffer`. TypeScript parsing uses the same Acorn extension in every environment. Hosts choose which modules guests can load.
- **Saved continuations can be replayed.** Continuation bytes are authenticated against `continuationKey`, not single-use: anyone holding a copy can resume it again. Track which continuations you've already resumed (see example 3).

---

## Confinement, resources, and portability

### Sandbox confinement and limits
ForkScript inherits PsychoScript's strict confinement model:
- **No ambient I/O:** No `fetch`, `fs`, `process`, timers, or host globals — guest code only sees capabilities passed explicitly in `globals` or `fx`.
- **No dynamic code or prototype mutation:** Strict mode only; no `eval`, `Function`, `with`, `Object.setPrototypeOf`, `__proto__`, `Proxy`, or `Reflect`.
- **Unforgeable lexical capabilities:** `Fx.define(..., { lexical: true })` (or the low-level `Fx.op("Name")` primitive) creates lexical capabilities that cannot be intercepted by string name or wildcard handlers (`Fx.wildcard`).
- **Configurable limits:** `limits.timeoutMs`, `limits.maxOutputBytes` (setting `valueTruncated: true` when a result value is truncated), and `limits.maxValueDepth` (default `32`, range `1` to `256`, enforced across host boundaries and `JSON.stringify` and preserved across snapshots), plus Rust-specific `Limits::max_heap_bytes`, `Limits::max_source_bytes`, `Clock::ThreadCpu`, and `Limits::slice_ms`.
- **Fixed caps and binary built-ins:** strings up to 2^24 characters, arrays up to 10,000,000 elements, buffers and typed arrays up to 10,000,000 bytes, `BigInt` up to 2^20 − 64 bits, and at most 10,000 pending promises. Both VMs support `ArrayBuffer`, `DataView` and all twelve typed arrays, including `Float16Array` and the BigInt views. Overlapping views of a local buffer stay aliased within a shot. A buffer allocated outside the handler remains shared. See [`rust/README.md`](rust/README.md) and [`interpreter-support.md`](interpreter-support.md).

### Resource guards and continuation serialization
- **Resource guards:** `Fx.guard({ allowSerialize, oneShotOnly, onFork, onSuspend, onAbort })` lets guest code enforce one-shot or non-serializable invariants and run lifecycle hooks before a continuation forks, serializes, or aborts.
- **Authenticated bytes:** Guest (`k.toBytes()` / `Continuation.fromBytes(bytes)`) and host (`k.toBytes()` / `runtime.resumeContinuation(bytes, value)`) continuations are authenticated and encrypted under `continuationKey` (ephemeral CSPRNG key per runtime by default; pass a shared 32-byte key for cross-process migration) with distinct v2 domain separation between guest and host envelopes, and decoded atomically before committing to live VM state.

---

## Benchmarks

The following historical measurements predate the v0.20.0 integration. To measure this checkout, run `perf/rust.bench.ts` with Strobe against a pinned fork commit and follow the [Rust verification guide](rust/AGENTS.md).

Measured on Apple Silicon macOS (`--release` with thin LTO for Rust; Bun for TypeScript), comparing ForkScript against the upstream PsychoScript baseline (`abd7ad3`):

### Baseline overhead (programs without effects)

| Implementation | Benchmark suite | Geomean wall-clock change | Geomean retired-instructions change |
|---|---|---:|---:|
| **Rust VM (`--release`)** | 16 PsychoScript workloads (numeric loops, fib, array callbacks, promise/tool fan-out, JSON, generators, Map/Set, typed arrays) | **`-1.31%`** | **`-0.21%`** |
| **TypeScript VM (Bun)** | 14 PsychoScript workloads | **`-1.69%`** | not measured |

Negative means ForkScript was slightly faster than upstream; both are within run-to-run noise. Programs that never use effects don't pay for them: the `Fx` machinery initializes on first use, async functions skip capturing a handler when none is installed, and the Rust VM fits each object's world tag beside a one-byte combined GC and copy-on-write barrier without growing its value representation.

### Effects, isolated worlds, and serialization

| Benchmark | Rust VM (`--release`) | TypeScript VM (Bun) |
|---|---:|---:|
| One-shot `perform` / `resume` (`{ oneShot: true }`) | **2.23M ops/s** (`448 ns/op`) | **740K ops/s** (`1.4 µs/op`) |
| Multi-shot (default) `perform` / `resume` | **1.48M ops/s** (`677 ns/op`) | **627K ops/s** (`1.6 µs/op`) |
| One `Fx.intercept` call | **1.11M ops/s** (`901 ns/op`) | not measured |
| Isolated branches over a `200`-object graph (64 leaves) | **2.84 ms** (**1.32× faster** than `structuredClone` at `3.76 ms`) | **13.07 ms** |
| A large catalog created outside the handler (so never copied) plus small per-branch state (64 leaves) | **0.21 ms** (**17.9× faster** than `structuredClone`) | not measured |
| Guest `toBytes` + `fromBytes` + `resume` (small frame) | **54 µs/rt** (`921 B`) | **189 µs/rt** (`2,860 B`, bundles bytecode) |
| Guest `toBytes` + `fromBytes` + `resume` (100-object state) | **318 µs/rt** (`6,202 B`) | not measured |
| Host `pause -> to_bytes -> resume_continuation` in another runtime | **391 µs/rt** (`1,896 B`) | not measured |

"Not measured" means the TypeScript benchmark harness doesn't have that case yet, not that the feature is missing: every row's feature works in both VMs.

---

## Examples

Run all four TypeScript examples against the real VM with `bun run examples/verify.ts`:

- [`examples/01-durable-branching-agent.ts`](examples/01-durable-branching-agent.ts): a branching AI agent with isolated workspace overlays, a shared dollar budget, pause and resume across runtimes with hot-swapped handlers, and a `forkscript/effect` `Layer` variant.
- [`examples/02-deterministic-fault-simulation.ts`](examples/02-deterministic-fault-simulation.ts): exhaustive interleaving exploration and deterministic multi-shot fault injection over `async`/`await` + `Promise.all`.
- [`examples/03-seaside-multitab-flow.ts`](examples/03-seaside-multitab-flow.ts): a multi-tab checkout flow with a working back button, written as straight-line code backed by portable continuation tokens.
- [`examples/04-smc-probabilistic-and-sandbox.ts`](examples/04-smc-probabilistic-and-sandbox.ts): sequential Monte Carlo particle filtering (cloning and pruning particles via continuations) and attenuated lexical capability sandboxes (`{ lexical: true }`, a `oneShotOnly` `ResourceGuard`).

---

## Upstream synchronization

This tree integrates [PsychoScript v0.20.0](https://github.com/anomalyco/psychoscript/tree/v0.20.0) (Rust 0.9.0). ForkScript keeps its own package versions and release schedule. The Rust package is still `forkscript`. Local Cargo consumers should point at `rust/crates/psychoscript`.

Each sync records the fork tip as the first parent and the reviewed `upstream/dev` commit as the second. Compare new upstream changes with that second parent. The [integration notes](AGENTS.md#upstream-sync) cover fork-owned hooks, excluded packages, fixture checks and the two-engine verification workflow.

## Attribution & License

ForkScript is an independent fork of [PsychoScript](https://github.com/anomalyco/psychoscript), licensed under the [MIT License](LICENSE).
