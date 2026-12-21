#!/usr/bin/env bun

import { $ } from "bun"
import assert from "node:assert/strict"
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pack } from "../../../script/pack-tarball.js"

const pkg = path.resolve(import.meta.dir, "..")
const tsc = path.resolve(pkg, "../../node_modules/.bin/tsc")
const { devDependencies, version } = await Bun.file(path.join(pkg, "package.json")).json() as {
  devDependencies: Record<string, string>
  version: string
}
const forkscript = await pack()
await $`rm -rf dist .pack && ${tsc} -p tsconfig.build.json && bun pm pack --destination .pack`.cwd(pkg).quiet()
const alchemy = path.join(pkg, ".pack", `forkscript-alchemy-${version}.tgz`)
assert(await Bun.file(alchemy).exists())

// Check every declaration, including helpers that aren't directly exported.
const dist = path.join(pkg, "dist")
const declarations = (await readdir(dist, { recursive: true })).filter((name) => name.endsWith(".d.ts"))
assert(declarations.length > 0)
for (const name of declarations) {
  const file = path.join(dist, name)
  const source = await Bun.file(file).text()
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")
  assert.doesNotMatch(code, /\bany\b/, name)
  for (const [, specifier] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|<reference\s+path=)["']([^"']+)["']/g)) {
    if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) continue
    const resolved = path.resolve(path.dirname(file), specifier)
    assert(resolved.startsWith(dist + path.sep), `${name} leaks ${specifier}`)
  }
}
console.log(`PASS ${declarations.length} declarations contain no any or paths outside dist`)

const node = `
import { Effect } from "effect"
import { Sandbox, type RunOutcome } from "@forkscript/alchemy"
import { EvalForkScript } from "@forkscript/alchemy/ai"
import { makeSqlCheckpointStore, sqlMigrations } from "@forkscript/alchemy/sql"
import { FakeWakeScheduler, MemoryCheckpointStore } from "@forkscript/alchemy/testing"
import { Eval } from "@alchemy.run/ai/CodeMode"

const run: Promise<RunOutcome> = Effect.runPromise(Effect.gen(function* () {
  const sandbox = yield* Sandbox.make("consumer", { continuationKey: "test" })
  // @ts-expect-error a raw session string is not a checkpoint id
  sandbox.resume("not-a-checkpoint")
  return yield* sandbox.run("return 1")
}).pipe(Effect.provide(MemoryCheckpointStore.layer), Effect.provide(FakeWakeScheduler.layer)))
const evaluator: Promise<Eval["Service"]> = Effect.runPromise(Effect.gen(function* () { return yield* Eval }).pipe(Effect.provide(EvalForkScript)))
makeSqlCheckpointStore({ dialect: "sqlite" })
sqlMigrations({ dialect: "pg" })
// @ts-expect-error unsupported SQL dialect
makeSqlCheckpointStore({ dialect: "other" })
`
const worker = `
import { Effect } from "effect"
import { Sandbox, type CheckpointStoreService } from "@forkscript/alchemy"
import { EvalForkScript } from "@forkscript/alchemy/ai"
import { makeD1CheckpointStore, makeDurableObjectRuntimeLayers, makeKVSessionStorage, makeR2SessionStorage } from "@forkscript/alchemy/cloudflare"
import type { QueryDatabaseClient } from "@alchemy.run/cloudflare/D1/QueryDatabase"
import type { ReadWriteNamespaceClient } from "@alchemy.run/cloudflare/KV/ReadWriteNamespace"
import type { ReadWriteBucketClient } from "@alchemy.run/cloudflare/R2/ReadWriteBucket"

declare const db: QueryDatabaseClient, kv: ReadWriteNamespaceClient, bucket: ReadWriteBucketClient
Effect.gen(function* () {
  const sandbox = yield* Sandbox.make("worker", { continuationKey: "test" })
  const store: CheckpointStoreService = yield* makeD1CheckpointStore(db)
  makeDurableObjectRuntimeLayers(sandbox)
  yield* makeKVSessionStorage(kv)
  yield* makeR2SessionStorage(bucket)
  // @ts-expect-error KV cannot provide D1 atomicity
  makeD1CheckpointStore(kv)
  return { store, EvalForkScript }
})
`
const aws = `
import { Effect } from "effect"
import type { CheckpointStoreService } from "@forkscript/alchemy"
import { makeDynamoDBCheckpointStore, makeS3BlobStore, checkpointTableProps } from "@forkscript/alchemy/aws"
import type { Bucket } from "@alchemy.run/aws/S3/Bucket"
import type { Table, TableProps } from "@alchemy.run/aws/DynamoDB/Table"

declare const table: Table, bucket: Bucket
const props: TableProps = checkpointTableProps()
Effect.gen(function* () {
  const blobs = yield* makeS3BlobStore(bucket)
  const store: CheckpointStoreService = yield* makeDynamoDBCheckpointStore(table, { blobs })
  // @ts-expect-error an S3 bucket is not a DynamoDB table
  makeDynamoDBCheckpointStore(bucket)
  return store
})
`

const consumer = await mkdtemp(path.join(tmpdir(), "forkscript-alchemy-"))
const write = (file: string, text: string) => Bun.write(path.join(consumer, file), text)

// Alchemy's deployment types transitively load Node and React. Use Cloudflare's
// importable types for Worker bindings so the platforms don't redeclare globals.
// The two runtime modules are only available in the ambient version of the SDK.
async function workerEnvironment() {
  const names = `Ai AiGateway AiGatewayLog AiModels AiModelsSearchObject AiModelsSearchParams AiOptions
    AiSearchInstance AiSearchNamespace AnalyticsEngineDataset Artifacts ArtifactsCommitMetadata
    ArtifactsCreateRepoResult ArtifactsCreateTokenResult ArtifactsErrorCode ArtifactsRepo ArtifactsRepoInfo
    ArtifactsRepoListResult ArtifactsTokenListResult ArtifactsTreeEntry ArtifactsTreeEntryType BrowserRun
    CloudflareWorkersModule D1Database DispatchNamespace DurableObjectNamespace DynamicDispatchOptions
    ExecutionContext Fetcher Flagship Hyperdrive ImagesBinding KVNamespace KVNamespaceGetOptions
    KVNamespaceGetWithMetadataResult KVNamespaceListOptions KVNamespaceListResult KVNamespacePutOptions
    Queue R2Bucket RateLimit Rpc SendEmail Service Socket StreamBinding workerdResourceLimits WorkerLoader
    WorkerLoaderModule WorkerVersionMetadata Workflow`
  await write("bindings.d.ts", `import * as CF from "@cloudflare/workers-types"
declare global {
${names.split(/\s+/).map((name) => `  export import ${name} = CF.${name}`).join("\n")}
}`)
  const sdk = await Bun.file(path.join(consumer, "node_modules/@cloudflare/workers-types/index.d.ts")).text()
  const modules = sdk.match(/^declare module "cloudflare:(?:workers|pipelines)" \{[\s\S]*?^\}/gm)
  assert(modules && modules.length === 2, "Expected Workers and Pipelines declarations")
  await write("modules.d.cts", modules.join("\n"))
}

// beta.88 references unpublished Distilled sources in five AWS declarations.
// Reject every other diagnostic, including any from our own .d.ts files.
function upstreamAws(line: string) {
  return /^node_modules\/@alchemy\.run\/aws\/lib\/(Assets|EC2\/hosted|S3\/Bucket)\.d\.ts\(\d+,\d+\): error TS2307: Cannot find module '(?:\.\.\/){3,4}submodules\/distilled\/packages\/core\/src\/(protocol-http|sdk-error)\.ts'/.test(line)
    || /^node_modules\/@alchemy\.run\/aws\/lib\/(Lambda\/EventInvokeConfig|Logs\/LogRetention)\.d\.ts\(\d+,\d+\): error TS2834:/.test(line)
}

async function check(name: string, code: string) {
  await write(`${name}.ts`, code)
  const config = `tsconfig.${name}.json`
  await write(config, JSON.stringify({
    compilerOptions: {
      strict: true, target: "ESNext", module: "NodeNext", moduleResolution: "NodeNext", skipLibCheck: false,
      ...(name === "worker" ? { lib: ["ESNext", "WebWorker"], types: [] } : { types: ["node"] }),
    },
    files: name === "worker" ? ["worker.ts", "bindings.d.ts", "modules.d.cts"] : [`${name}.ts`],
  }))
  const start = performance.now()
  const result = await $`${tsc} --noEmit --pretty false -p ${config}`.cwd(consumer).nothrow().quiet()
  const output = `${result.stdout}${result.stderr}`.trim()
  if (result.exitCode !== 0 || output) {
    const lines = output.split(/\r?\n/)
    if (name !== "aws" || result.exitCode !== 2 || !lines.every(upstreamAws)) throw new Error(output || `tsc exited ${result.exitCode}`)
    console.warn(`@alchemy.run/aws beta.88 has ${lines.length} known upstream diagnostics:\n${output}`)
    await $`${tsc} --noEmit --pretty false --skipLibCheck true -p ${config}`.cwd(consumer)
  }
  console.log(`PASS ${name} consumer${output ? " (upstream exception above)" : " (strict declarations)"} (${Math.round(performance.now() - start)}ms)`)
}

try {
  await write("package.json", JSON.stringify({
    private: true, type: "module",
    dependencies: {
      ...devDependencies, forkscript: `file:${forkscript}`, "@forkscript/alchemy": `file:${alchemy}`,
      // Optional peers referenced by Alchemy's public platform and SQL types.
      "@effect/platform-node": devDependencies.effect, "@types/node": "26", "@types/react": "19",
      "@types/pg": "8", pg: "8", mysql2: "3",
    },
    overrides: { effect: devDependencies.effect },
  }))
  await $`npm install --ignore-scripts --no-audit --no-fund`.cwd(consumer).quiet()
  await copyFile(path.join(import.meta.dir, "consumer.mjs"), path.join(consumer, "consumer.mjs"))
  await $`node consumer.mjs`.cwd(consumer)
  await workerEnvironment()
  await check("node", node)
  await check("worker", worker)
  await check("aws", aws)
} finally {
  await rm(consumer, { recursive: true, force: true })
}
