# `@forkscript/alchemy`

Capability-wired ForkScript sandboxes, zero-replay forkable durable continuations, multi-turn sessions, and a drop-in `@alchemy.run/ai` Code Mode backend for [Alchemy v2](https://alchemy.run).

## Install

```sh
pnpm add @forkscript/alchemy forkscript effect alchemy
```

Install only the optional provider packages you use:

- **Cloudflare Workers / Durable Objects / R2 / KV / D1:** `@alchemy.run/cloudflare`
- **AWS Lambda / S3 / DynamoDB / EventBridge Scheduler:** `@alchemy.run/aws`
- **SQL (Neon, PlanetScale, Postgres, MySQL, Turso/libSQL, D1):** `@alchemy.run/sql`
- **Alchemy AI Code Mode (`AI.Eval`):** `@alchemy.run/ai`

## What it does

1. **Two-sided capability confinement (`alchemy/CapabilityGraph`):** `Sandbox.make(name, ...)` frames capability acquisition as a named `Sandbox:<name>` term at plan time and runs every guest host call (including resumed and forked shots) inside `Graph.calling("Sandbox", name)` under an Effect `Supervisor`. Alchemy derives least-privilege Cloudflare bindings and AWS IAM strictly from what you expose to the guest, and even a guest `try/catch` cannot swallow a `CapabilityDenied` defect.
2. **Zero-replay, forkable durable continuations (`Host.fx`):** Guest TypeScript writes ordinary `for` loops and `try/finally` blocks, pauses mid-execution with `Alchemy.suspend`, `Alchemy.sleep`, `Alchemy.schedule`, or `Alchemy.waitForWebhook`, persists authenticated/encrypted `forkscript-host-continuation-v2` bytes to your store, and exits cleanly. Later you can `resume` once, `fork` the exact same immutable checkpoint into multiple isolated timelines, `fail` (catchable by guest `try/catch`), or `abort` (unwinding guest `finally` blocks and blocking future forks).
3. **Drop-in `@alchemy.run/ai` Code Mode backend (`EvalForkScript`):** Replaces QuickJS WASM or Cloudflare Worker Loaders on `AI.Eval` with a pure JS/TS ForkScript VM (zero WASM binary, erasable TypeScript, captured `console`/`text` output, and program-relative stack frames).
4. **Durable multi-turn agent REPL (`SessionStorage`):** Wraps `runtime.experimental.session` with optimistic CAS turns, offloaded cold blobs, and automatic rollback to the last committed idle snapshot on failure.

## Quick start: pause mid-loop, then resume and fork

```ts
import { Sandbox } from "@forkscript/alchemy"
import { r2Get } from "@forkscript/alchemy/cloudflare"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect } from "effect"

export const Invoices = Cloudflare.R2.Bucket("Invoices")

const makeInvoiceSandbox = Effect.gen(function* () {
  const sandbox = yield* Sandbox.make("invoice-agent", {
    continuationKey: yield* getContinuationKey,
    limits: { timeoutMs: 10_000, maxLiveObjects: 50_000 },
    init: Effect.gen(function* () {
      const bucket = yield* Cloudflare.R2.ReadBucket(Invoices)
      return {
        globals: {
          readInvoice: r2Get(bucket, { prefix: "invoices/", maxBytes: 256_000 }),
        },
      }
    }),
  })
  return sandbox
})
```

Guest TypeScript submitted at runtime:

```ts
const invoice = JSON.parse(readInvoice("2026-12.json") ?? "{}")
const approved = Alchemy.suspend("approval", { vendor: invoice.vendor, total: invoice.total })
return approved ? { paid: invoice.total } : { skipped: invoice.vendor }
```

Host lifecycle operations:

```ts
const paused = yield* sandbox.run(guestCode)
if (paused._tag === "Suspended") {
  // Fork two parallel timelines from the exact same frozen checkpoint:
  const approveBranch = yield* sandbox.fork(paused.checkpointId, true, { label: "approve" })
  const rejectBranch = yield* sandbox.fork(paused.checkpointId, false, { label: "reject" })
  const lineage = yield* sandbox.tree(paused.rootId)
}
```

## Drop-in `@alchemy.run/ai` Code Mode evaluator

```ts
import { EvalForkScript } from "@forkscript/alchemy/ai"
import { Effect } from "effect"

const program = myCodeModeAgent.pipe(Effect.provide(EvalForkScript))
```

Use `makeForkScriptEvaluator({ timeoutMs, limits })` when you need custom execution budgets.

## Subpath exports

| Subpath | Contents |
|---|---|
| `@forkscript/alchemy` | `Sandbox`, `CheckpointStore`, `WakeScheduler`, `makeCallbackWakeScheduler`, `SessionStorage`, `BranchContext`, `referSandbox`, `makeSandboxWebhookRouter`, `makeSandboxManagementRouter`, `makeSandboxHttpRouter`, schemas, and tagged errors |
| `@forkscript/alchemy/ai` | `EvalForkScript` (`Layer<AI.Eval>`) and `makeForkScriptEvaluator` |
| `@forkscript/alchemy/cloudflare` | `makeDurableObjectCheckpointStore` (transactional SQLite + `DurableObjectCallbacks` via `createScheduled`), `makeDurableObjectSessionStorage`, `makeDurableObjectRuntimeLayers`, `makeD1CheckpointStore`, `makeD1SessionStorage`, `makeR2CheckpointBlobStore`, `makeR2SessionStorage`, `makeKVSessionStorage`, and closed-registry guest helpers (`r2Get`, `r2Put`, `kvGet`, `kvPut`, `d1Query`, `queueSend`, `aiRun`, `deriveSandboxKeys`) |
| `@forkscript/alchemy/aws` | `checkpointTableProps`, `makeDynamoDBCheckpointStore` (conditional `UpdateItem` claims, `TransactWriteItems` forks, S3 offload above 256 KiB), `makeDynamoDBSessionStorage`, `makeS3BlobStore`, `makeS3Objects`, `makeS3SessionStorage`, `makeAwsWakeScheduler`, and scoped S3/DynamoDB guest helpers (`getObject`, `putObject`, `listObjects`, `getItem`, `putItem`, `query`) |
| `@forkscript/alchemy/sql` | `makeSqlCheckpointStore`, `makeSqlSessionStorage`, `sqlMigrations`, `sqlStatements`, `toSqlBytes`, `fromSqlBytes` across `"pg"`, `"mysql"`, and `"sqlite"` (Neon, PlanetScale, Postgres, MySQL, libSQL/Turso, D1) |
| `@forkscript/alchemy/testing` | `MemoryCheckpointStore`, `FakeWakeScheduler`, `MemorySessionStorage`, `withCapabilityPolicy`, and `replayCheckpointLocally` |

## Security & operational notes

- **HTTP separation:** Expose `makeSandboxWebhookRouter(sandbox)` publicly for HMAC-SHA256 signed `/webhooks/:token` callbacks (returns `202` with `{ _tag }` only, never leaking guest outputs or chained bearer URLs). Management routes (`/run`, `/checkpoints/:id/*`) in `makeSandboxManagementRouter` and `makeSandboxHttpRouter` deny access by default (`403`) unless you supply an explicit `authorize` callback.
- **Webhook caps:** Fork-mode webhooks are disabled by default (`webhook.allowFork: false`). Set `webhook.maxTtlMs` to cap guest-requested token lifetimes.
- **Abort & crash recovery:** Aborting a checkpoint unwinds guest `finally` blocks (skipping `catch`), cancels pending wakeups, and blocks future `fork` calls on that checkpoint. Crashed `"running"` claims expire after `claimLeaseMs` (default `60_000` ms) so retries can safely reclaim them.
- **Worker compatibility & local replay:** `@forkscript/alchemy` and `@forkscript/alchemy/cloudflare` bundle with zero Node imports. Alchemy's Cloudflare `WorkerBridge` currently enables `nodejs_compat` by default (from compatibility date `2026-08-04`), which also keeps `globalThis.Buffer` aligned so exported Worker checkpoints can be replayed locally in Node with `replayCheckpointLocally`.
- **Execution timeout:** ForkScript tracks `timeoutMs` across the active lifetime of a continuation (including time spent awaiting host calls).
