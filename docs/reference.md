# ForkScript Runtime & Host Reference

This reference covers the host API surface, runtime guarantees, confinement model, serialization semantics, and detailed benchmarks for [ForkScript](../README.md). For pure-Rust embedder APIs (`HostCtx`, `LiveSession`, `CompiledModule`, `wasm32`, `LocaleProvider`), see [`rust/README.md`](../rust/README.md). For ECMAScript and Web built-in coverage, see [`interpreter-support.md`](../interpreter-support.md).

---

## Host API, compilation, and runtime reuse

Beyond `Host.fx`, ForkScript exposes the host surface across both the Promise (`forkscript`) and Effect (`forkscript/effect`) APIs:

- **`Host.fn(f, options)` and `Host.durableFn({ start, wait, cancel, properties })`:** expose sync, async, sync-thenable, or suspend-surviving durable functions. For async `Host.fn`, `idempotent` can be `true` or a per-call predicate `idempotent: (args) => boolean` evaluated once when the call is queued (a throwing or non-`true` return marks that call non-idempotent). Pass `source` to preserve a wrapper's `name` and `length`, `properties` to attach own members, `constructible: true` for `new`, and `takesFunctions: true` / `snapshot: { encode, decode }` for host-returned callbacks.
- **`Host.observe(value, { before, after })`:** wraps a `Host.fn`, `Host.durableFn`, `Host.namespace`, or plain host function with `before` and `after` hooks (in both the Promise and Effect APIs). `before` runs before each call (failing stops the call); `after` fires once when the call finishes with `success`, `failure`, or `interrupted` — never on suspend. For durable functions, `before` runs once before `start` and `after` runs when `wait` finishes or `cancel` completes an abort. A sync host function with sync hooks stays synchronous in the Promise API.
- **`translate` boundary options:** pass `translate: { functions, promises }` to `Runtime.make` / `ForkScript.make` to control how guest functions and promises cross into host calls (including `Host.fx` arguments) and out in run results. Host-call arguments reject functions and promises by default, while run results omit functions and await promises by default. Pass `{ functions: "drop", promises: "await" }` to apply drop/await on host calls as well, or `{ functions: "mark" }` to substitute `Host.functionMarker` wherever a guest function appeared so the host can detect it without calling it (markers cannot be passed back into the VM).
- **`runtime.compile(code)` and `Script`:** compiles a program once and returns `{ ok: true, value: script }` (or `{ ok: false, error }`). `script.code` is the source and `script.ast` is its shared ESTree syntax tree (matching `parseProgram`, read-only), so hosts that inspect a program before executing it parse only once. `runtime.execute()` and `runtime.program()` accept either `string` or `Script`.
- **Built-in reuse and process compile cache:** `Runtime.make` reuses untouched built-in object sets across runs (up to 8 idle sets per runtime, discarded if a run mutates a built-in, fails, suspends, resumes, or leaves host work pending; pass `reuse: false` to disable). Within each language mode, identical source texts up to 100,000 characters share a process-wide 64-entry parse/bytecode cache. `Runtime.make({ engine })` (`"jsc" | "v8" | "spidermonkey"`) optionally hints VM warm-up tuning (auto-detected by default).

---

## TypeScript & inline `runtime.run` notes

- **`runtime.run(fn, input)` source isolation:** only the function's source goes into the sandbox, not its lexical surroundings. Naming a variable from host code causes a `ReferenceError` inside the VM; pass data in as `input` (any JSON value) and host capabilities through `globals` or `fx`. `runtime.run` rejects functions it cannot send as source (bound and native functions, object methods, classes) and non-JSON input (`Date`, `Map`, class instances, cycles), naming the path to the offending value. Under Bun, Bun's transpiler can inline a surrounding `const` string or number into the function source, so do not rely on that behavior either way.
- **Typed results:** `runtime.run` types `result.value` from the function's return value (as the JSON value it becomes). When `limits.maxOutputBytes` cuts a value short, `result.valueTruncated` is `true` and `result.value` is a truncated string.
- **Erasable TypeScript mode:** `Runtime.make()` defaults to plain JavaScript; `ForkScript.make()` (in both `forkscript` and `forkscript/effect`) defaults to erasable TypeScript (`typescript: true`). A compiled `Script` keeps its own language mode across runs and restores. Type annotations, interfaces, and `satisfies` are erased without type checking; syntax requiring runtime lowering (such as `enum` or parameter properties) is rejected. Use [`@forkscript/content-mapper`](../packages/content-mapper/README.md) or `tsc` for static checking.
- **Typed capability injection:** `Fx.provide("llm", liveLLM).runWith(fn, ...args)` passes capabilities as a first argument so `tsc` verifies every requested capability is provided. Binding a namespace name in the type (`Fx.define<Shape, "LLM">("LLM")`) lets you pass it directly through `Fx.use(liveLLM).runWith(({ LLM }) => ...)`.
- **Bounded promise exploration:** `Fx.explorePromisesReport(fn, { maxBranches: 20 })` returns `{ outcomes, truncated, exploredBranches, maxBranches }` so callers can tell whether the schedule search finished. It accepts a positive safe integer budget (default `1024`), and `exploredBranches` counts schedules rather than distinct return values.
- **Persistent sessions:** for in-flight cells, use `session.suspend()` and `runtime.experimental.resume(state)` (resuming each program once). A session store can unload cold bindings and load them on first access. Guest handlers and tail host effects work in cells; full `Host.fx` capture is refused because capturing the VM would take ownership of sibling cells.

---

## Promise schedules and replay

`Fx.explorePromises(fn, options)` and `Fx.explorePromisesReport(fn, options)` default to `order: "fifo"`. Each reaction joins the tail of the queue when its promise settles, or immediately on registration if already settled. A job runs until it finishes or suspends. Newly queued work goes behind everything already ready. A closed guest computation has one schedule and an empty choice list. Queue external arrivals with `Fx.enqueueTask(label, callback)` inside the region. Once the ready queue empties, the VM explores each pending task as the next arrival. Callbacks may enqueue more work. Real host I/O remains the host's responsibility.

Use `order: "adversarial"` to try all ready-job permutations up to `maxBranches` (default 1,024). This is the former default. It can produce outcomes impossible with FIFO. The low-level `Fx.runDelimited` still asks `Fx.Schedule` for a choice whenever multiple jobs are ready.

When the returned promise rejects, `Fx.explorePromisesReport` records that schedule with `rejected: true` and the reason in `value`, then continues exploring siblings. Replay returns the same rejected outcome. `Fx.explorePromises` and `Fx.runDelimited` still throw the reason. Scheduler errors such as an invalid replay or a promise that never settles still throw.

Each outcome has `value` and `schedule: number[]`. The schedule contains zero-based ready-queue indices only at choice points, including task arrivals. Pass `replay: outcome.schedule` to the report with the original ordering policy to run just that path. Missing, extra, fractional or out-of-range picks throw a RangeError. With `trace: true` on the report, each outcome also has `steps: { jobIndex: number, task?: string, line?: number, column?: number }[]`. Steps cover every dispatch, including uncontested jobs. A task carries its label. A traced report sets `fifoContended` if several microtasks were ready together under FIFO. Coordinates are one-based in the submitted source, with UTF-16 columns. An await points to the suspension and a callback to its registration. Internal work can lack coordinates.

For reproducible time and draws use `Runtime.make({ deterministic: { nowMs: 123456, seed: 42 } })` or Rust `Runtime::make().deterministic(123456, 42)`. TypeScript also accepts `deterministic: true` for zeroes. Use an integral timestamp within the Date range and a nonnegative safe integer seed for cross-engine replay. `Date.now()`, `Date()` and zero-argument `new Date()` read the fixed timestamp. The fixed clock uses UTC for local Date methods and ISO date-times. For portable comparisons, use epoch values or ISO strings. Locale formatting depends on host data. Each run starts its own SplitMix64 stream for `Math.random()`, taking the high 53 bits per draw. Resume snapshots with the same settings. Replay the same draw order and host inputs. Promise exploration restores the starting cursor on exit. To continue from a selected deterministic outcome, call `Fx.restoreRandomState(outcome.randomState)`. For custom handlers, save `Fx.randomState()` before performing an operation and restore it after resumption to share a starting position across shots. Host clocks for timeouts, run IDs and crypto remain independent. Omit the option for ordinary host behavior.

`limits.maxLiveObjects` is optional on TypeScript. At VM checkpoints it counts reachable guest objects once, excluding built-ins. A single instruction can allocate several objects before the next check. Rust's collector uses `Limits::default().with_max_live_objects(n)` or `Limits { max_objects: Some(n), ..Default::default() }` and defaults to 2,000,000. Both report `ObjectLimitExceeded`. Object representations and checkpoints differ, so exact counts can differ between engines.

---

## Pending work in a guest handler

In both VMs, `Fx.perform` pauses the work started under the matching `Fx.handle`. That includes the call that performed, other calls waiting at an `await`, queued callbacks, and callbacks waiting for a promise to settle. Even a task that nobody awaits pauses. Work outside the handler can still run.

Each `k.resume(value)` runs a fresh copy of the paused work. Ready jobs keep their order within each copy. The caller gets the answer for that whole run of the body, including any `return` or `throw` clause. An operation the handler does not match goes to the handlers around that `k.resume` call, whichever part of the paused work performs it. For example, both runs below finish the other member of `Promise.all` too.

```js
const choose = async () => {
  await 0
  return Fx.perform("pick")
}
return await Fx.handle(async () => await Promise.all([choose(), 5]), {
  pick(_, k) { return Promise.all([k.resume(1), k.resume(2)]) }
})
// [[1, 5], [2, 5]]
```

- `k.throw(error)` runs a copy with an exception at the pause. `oneShot: true` allows one resume or throw and prevents cloning.
- With `isolate: false`, the runs share objects and variables captured by closures. That includes a synchronous or async generator paused at a `yield`. If one run finishes it, the next run finds it finished. The same goes for a continuation held from an inner handler: once one run aborts it, the others find it aborted. Each run still has its own waits and promise completions.
- If a background task performs after the handler has already answered, resuming it gives that same answer. The task can finish, and the original caller keeps its result. If a synchronous body starts background work and returns a pending promise, the handler can return a different promise so an operation clause can supply the answer.
- An inner handler pauses only its own work. An effect handled farther out also pauses work in the nested handlers. The same boundary applies inside `Fx.runDelimited` and `Fx.explorePromises`. When the whole schedule is inside the handler, each run gets its own remaining jobs and queued arrivals.
- A promise created outside the handler stays shared. If it settles during the clause, a later resume can still use its result. Jobs made ready while paused join behind jobs that were already ready.
- Each run can resolve and await its own promises, even if an outside object holds the promise and its `resolve` function. The promise object from before the pause never settles for code outside the handler. Await it in the handled body and return its value instead.
- A host call started before the pause runs once. All runs receive its result or failure, including runs started after delivery. Isolated runs get separate copies of mutable host data. Calls made after resumption run separately. Dropping or aborting the continuation cannot undo a call.
- `k.toBytes()` saves pending guest work. It refuses a call still in flight or a reference to an unsettled outside promise, even before the first wait. Wait for delivery before saving the continuation, or use `program.suspend()` to save the whole program with a resumable host call.

### Dropping or aborting a continuation

If a clause returns without keeping or resuming `k`, the paused work stays stopped. Dropping it skips cleanup. Call `k.abort()` to run cleanup explicitly.

```js
const events = []
await Fx.handle(async () => {
  const task = async () => {
    try { await 0; Fx.perform("stop") }
    finally { events.push("task") }
  }
  try { await task() }
  finally { await 0; events.push("body") }
}, {
  async stop(_, k) {
    await k.abort()
    events.push("done")
  }
})
return events // ["task", "body", "done"]
```

Abort runs `finally` blocks and pending `.finally()` callbacks. It skips abandoned `catch` blocks, `.catch()` callbacks and ordinary work, even if a cleanup returns a value or exits a loop. A cleanup can catch errors in its own code.

Cleanup starts at the pause and follows the waiting callers outwards. Other pending tasks follow in the order they registered their current waits or callbacks. An early task that has already reached a second `await` can therefore follow a later task still at its first. Each cleanup finishes before the next starts. Resource guards run their `onAbort` hooks last.

Synchronous cleanup finishes before `k.abort()` returns. If cleanup awaits or a `.finally()` callback returns a promise, await the result of `k.abort()` to know when it is done. Avoid waiting for ordinary work that the abort just stopped. If cleanup fails, remaining cleanup still runs and the first failure reaches the caller. An async branch can report that failure as a rejected promise even before its first wait.

Aborting twice runs cleanup once. Aborting a multi-shot continuation also leaves any runs you already started alone. Aborting a consumed one-shot continuation skips the extra cleanup.

---

## Runtime guarantees and sharp edges

- **What each branch gets its own copy of:** by default, when a handler resumes `k` more than once, every object created inside the handled function is isolated per branch — plain objects, arrays, `Map`, `Set`, `Date`, `ArrayBuffer`, `DataView`, typed arrays, class instances, and variables captured by closures (passing `{ isolate: false }` disables per-branch isolation and shares those objects across resumptions). The Rust VM implements this with a write-barrier copy-on-write trail; the TypeScript VM clones reachable mutable objects at capture and resume. Two kinds of state remain shared on purpose: `Fx.shared` cells, and objects created outside the handled function. Host side effects outside the VM are not rolled back; a host call runs once per invocation in whichever branch called it.
- **Results, not exceptions:** a run resolves with `{ ok: true, value, metadata }` or `{ ok: false, error: { kind, message, location?, suggestions? } }`. An uncaught guest exception produces a failed result rather than a rejected promise. Failure messages format like Node uncaught errors (`name: message` followed by the guest stack, including `at async` frames), with `location` on the innermost frame. `metadata` holds whatever host functions recorded on the run (`null` if none did).
- **Supported environments:** the TypeScript VM runs on Node >= 24, Bun >= 1.4, and modern browsers (Chrome/Edge >= 140, Firefox >= 134, Safari >= 18.2; `Math.sumPrecise` requires Chrome 147, Firefox 137, or Safari 26.2). Browser execution requires a secure context (HTTPS or `localhost`) for `crypto.randomUUID`. The guest `Buffer` API requires a host with `Buffer`. TypeScript parsing uses the same Acorn extension in every environment, and hosts control which modules guests can load.
- **Saved continuations can be replayed:** continuation bytes are authenticated against `continuationKey`, not single-use — anyone holding a copy can resume it again. If you put continuation tokens in URLs or client state, track consumed IDs server-side and reject replays.
- **Cross-engine serialization boundaries:** TypeScript and Rust each serialize their own internal VM state, so TypeScript bytes resume in the TypeScript VM and Rust bytes resume in the Rust VM. For guest `k.toBytes()`, TypeScript bundles the bytecode units it needs, while Rust binds the program's SHA-256 digest and resumes only into the same program.

---

## Confinement, limits, and continuation security

### Sandbox confinement and limits

ForkScript inherits PsychoScript's strict confinement model:

- **No ambient I/O:** no `fetch`, `fs`, `process`, timers, or ambient host globals — guest code reaches outside capabilities only through `globals` or `fx`.
- **No dynamic code or host-prototype escape:** per-run guest prototypes stay isolated from the host, `Object.setPrototypeOf` is disallowed, `__proto__` behaves as an ordinary data key, `Function` exists with dynamic code construction disabled, and there is no `eval`, `with`, `Proxy`, or `Reflect` (see [`interpreter-support.md`](../interpreter-support.md)).
- **Unforgeable lexical capabilities:** `Fx.define(..., { lexical: true })` (or `Fx.op("Name")`) creates lexical capabilities that cannot be intercepted by string name or wildcard handlers (`Fx.wildcard`).
- **Configurable limits:** `limits.timeoutMs`, `limits.maxLiveObjects`, `limits.maxOutputBytes` (setting `valueTruncated: true` on truncation), and `limits.maxValueDepth` (default `256`, range `1` to `256`, enforced across host boundaries and `JSON.stringify` and preserved across snapshots), plus Rust-specific `Limits::max_heap_bytes`, `Limits::max_source_bytes`, `Clock::ThreadCpu`, and `Limits::slice_ms`.
- **Built-in caps and binary types:** strings up to 2^24 characters and `BigInt` up to 2^20 − 64 bits in both VMs. The TypeScript VM enforces fixed caps of 10,000,000 dense array elements, 10,000,000 buffer/typed-array bytes, and 10,000 reachable pending promises across live continuations and results. In Rust, `Limits::max_array_length` sets configurable defaults of 10,000,000 dense array elements (and `Buffer` bytes) and 80,000,000 `ArrayBuffer` bytes (8× the dense limit), while pending promises have no separate count cap beyond heap/object limits. Both VMs support `ArrayBuffer`, `DataView`, and all twelve typed arrays, including `Float16Array` and the BigInt views. Overlapping views of a local buffer stay aliased within a shot, while a buffer allocated outside the handler remains shared.

### Resource guards and continuation serialization

- **Resource guards:** `Fx.guard({ allowSerialize, oneShotOnly, onFork, onSuspend, onAbort })` lets guest code enforce one-shot or non-serializable invariants and run lifecycle hooks before a continuation forks, serializes, or aborts.
- **Authenticated bytes:** guest (`k.toBytes()` / `Continuation.fromBytes(bytes)`) and host (`k.toBytes()` / `runtime.resumeContinuation(bytes, value)`) continuations are authenticated and encrypted under `continuationKey` (ephemeral CSPRNG key per runtime by default; pass a shared 32-byte key for cross-process migration) with separate v2 domain separation between guest and host envelopes, and decoded atomically before committing to live VM state.

---

## Benchmarks

The measurements below predate the PsychoScript v0.20.0 integration. To measure the current checkout, run `perf/rust.bench.ts` with Strobe against a pinned commit and follow the [Rust verification guide](../rust/AGENTS.md).

Measured on Apple Silicon macOS (`--release` with thin LTO for Rust; Bun for TypeScript) against the upstream PsychoScript baseline (`abd7ad3`):

### Baseline overhead (programs without effects)

| Implementation | Benchmark suite | Geomean wall-clock change | Geomean retired-instructions change |
|---|---|---:|---:|
| **Rust VM (`--release`)** | 16 PsychoScript workloads (numeric loops, fib, array callbacks, promise/tool fan-out, JSON, generators, Map/Set, typed arrays) | **`-1.31%`** | **`-0.21%`** |
| **TypeScript VM (Bun)** | 14 PsychoScript workloads | **`-1.69%`** | not measured |

Negative means ForkScript was slightly faster than upstream; both are within run-to-run noise on those workloads. Async functions skip capturing a handler when none is installed, and the Rust VM initializes `Fx` lazily and fits each object's world tag beside a one-byte combined GC and copy-on-write barrier without growing its value representation.

### Effects, isolated worlds, and serialization

These rows were measured on 0.2.0. In 0.3.0, most programs that use effects run 9–30% slower on the TypeScript VM and within 9% on the Rust VM. See the [changelog](../CHANGELOG.md#performance) for the exceptions.

| Benchmark | Rust VM (`--release`) | TypeScript VM (Bun) |
|---|---:|---:|
| One-shot `perform` / `resume` (`{ oneShot: true }`) | **2.23M ops/s** (`448 ns/op`) | **740K ops/s** (`1.4 µs/op`) |
| Multi-shot (default) `perform` / `resume` | **1.48M ops/s** (`677 ns/op`) | **627K ops/s** (`1.6 µs/op`) |
| One `Fx.intercept` call | **1.11M ops/s** (`901 ns/op`) | not measured |
| Isolated branches over a `200`-object graph (64 leaves) | **2.84 ms** (**1.32× faster** than `structuredClone` at `3.76 ms`) | **13.07 ms** |
| Large outer catalog (never copied) + small per-branch state (64 leaves) | **0.21 ms** (**17.9× faster** than `structuredClone`) | not measured |
| Guest `toBytes` + `fromBytes` + `resume` (small frame) | **54 µs/rt** (`921 B`) | **189 µs/rt** (`2,860 B`, bundles bytecode) |
| Guest `toBytes` + `fromBytes` + `resume` (100-object state) | **318 µs/rt** (`6,202 B`) | not measured |
| Host `pause -> to_bytes -> resume_continuation` in another runtime | **391 µs/rt** (`1,896 B`) | not measured |

"Not measured" indicates the TypeScript benchmark harness does not include that case yet; every feature works in both VMs.

---

## Upstream synchronization

This repository integrates [PsychoScript at `02a95454`](https://github.com/anomalyco/psychoscript/tree/02a954549d25e0fe9feaaa66fe1cdd1566300155) (Rust 0.10.3 plus subsequent fixes) while maintaining independent package versions and release cadence. The Rust crate remains `forkscript` (at `rust/crates/psychoscript` for local path consumers). Each sync records the fork tip as the first parent and the reviewed `upstream/dev` commit as the second. See [`AGENTS.md`](../AGENTS.md#upstream-sync) for the integration workflow.

Both VMs require matching builds for saved runs and continuations. Complete existing work with the build that saved it. The TypeScript VM keeps snapshot format 5 and compiler version 8. Rust uses snapshot formats 38 and 39 for ordinary and deterministic runs, or 40 and 41 with labels. A pending shared rejection marker adds 4. Rust portable guest continuations use format 6. Recompile older Rust modules as PSBC v5. A host that generates JavaScript can supply a `PositionMap` through `Runtime::compile_with_positions` or `Runtime::compile_module_with_positions` to preserve source locations across module loading, suspension and replay.

The Rust compiler accepts JavaScript only. The TypeScript VM handles erasable TypeScript directly. The upstream `blood/` sources are included unchanged and do not yet implement ForkScript’s effects.
