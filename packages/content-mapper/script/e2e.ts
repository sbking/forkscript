#!/usr/bin/env bun

// End to end: packs forkscript and @forkscript/content-mapper, installs both into a fresh project, typechecks `.fork`
// files with the real TypeScript 7.1 `tsc --runExternalCode` (the repository's own `typescript@7.1.0-beta`), checks
// the diagnostics it reports at their `.fork` positions, and runs a `.fork` program in Bun and Node through the
// runtime loaders.

import { $ } from "bun"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pack } from "../../../script/pack-tarball.js"

const root = path.resolve(import.meta.dir, "../../..")
const mapperDir = path.resolve(import.meta.dir, "..")
const tsc = path.join(root, "node_modules/.bin/tsc")
const tsVersion = (await $`${tsc} --version`.text()).trim()

const forkscriptTarball = await pack()
await $`rm -rf dist .pack && ${tsc} -p tsconfig.build.json && bun pm pack --destination .pack`.cwd(mapperDir).quiet()
const mapperTarball = path.join(mapperDir, ".pack", (await readdir(path.join(mapperDir, ".pack"))).find((f) => f.endsWith(".tgz"))!)
// SAFETY: the manifest pins effect as a dev dependency.
const effect = ((await Bun.file(path.join(root, "package.json")).json()) as { devDependencies: Record<string, string> })
  .devDependencies.effect

const files: Record<string, string> = {
  "types.ts": `export type Ticket = { readonly id: string; readonly title: string }
`,
  // A guest program: type-only import, a host binding, effects, a collector, top-level await and return.
  "flow.fork": `import type { Ticket } from "./types.js"

declare const ticket: Ticket // bound by the host

const Triage = defineEffect("Triage", {
  label: (_title: string) => returns<"bug" | "feature">(),
})

// Try both labels: each branch comes back in one array
const both = Effect.collector(Triage, {
  label: (_title, k) => [...k.resume("bug"), ...k.resume("feature")],
})

const labels = Handlers.use(both).run(() => Triage.label(ticket.title))
const process = labels.length // a local name may shadow a host global
const checked = await Promise.resolve(process === 2)
return { id: ticket.id, labels, checked }
`,
  // A host importing the program beside Effect TS's own \`Effect\`.
  "host.ts": `import flow from "./flow.fork"
import fallback from "./fallback.fork"
import { Effect } from "effect"
import { ForkScript, type ForkProgram, type Json } from "forkscript"

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false
const exact: Equal<typeof flow, ForkProgram<{ id: string; labels: Array<"bug" | "feature">; checked: boolean }>> = true
// fallback.fork gives "fallback" when it falls through, which no type can see: it is any JSON, never \`1 | null\`.
const untyped: Equal<typeof fallback, ForkProgram<Json>> = true
// @ts-expect-error fallback.fork's result isn't narrowed to its one return
const narrowed: ForkProgram<1 | null> = fallback
void narrowed

const runtime = ForkScript.make()
const res = await runtime.execute(flow, { bindings: { ticket: { id: "T-7", title: "Login fails" } } })
if (!res.ok) throw new Error(res.error.message)
// @ts-expect-error a value cut short by maxOutputBytes is a string: check valueTruncated first
void res.value.labels
if (res.valueTruncated) throw new Error(res.value)
const labels: Array<"bug" | "feature"> = res.value.labels
// @ts-expect-error flow.fork's result has no such field
void res.value.missing
const summary = await Effect.runPromise(Effect.succeed(\`\${res.value.id}: \${labels.join(", ")}\`))
const fell = await runtime.execute(fallback, { bindings: { flag: false } })
console.log(JSON.stringify({ exact, untyped, summary, value: res.value, fallback: fell.ok ? fell.value : null }))
`,
  // A host file in the same program naming the guest \`Effect\` without importing it.
  "leak.ts": `export const leaked = Effect.perform("x")
`,
  "bad-fetch.fork": `const url = "https://x"
const page = await fetch(url)
return page
`,
  "bad-type.fork": `declare const n: number
const label: string = n
return label
`,
  "bad-export.fork": `export const x = 1
return x
`,
  "env.d.ts": `export interface ForkScriptGlobals {
  readonly db: { query(sql: string): Promise<Array<{ readonly id: number }>> }
  readonly fetch: (url: string) => Promise<string>
}
`,
  "globals.fork": `const rows = await db.query("select id from t")
const page = await fetch("https://example.com")
return { ids: rows.map((row) => row.id), size: page.length }
`,
  // Binds its own Cap and Handlers, which the preamble then leaves to it (under noUnusedLocals).
  "own.fork": `import { type Cap } from "forkscript"
declare const Handlers: { run<A>(fn: () => A): A }

const Log = defineEffect("Log", { line: (_text: string) => returns<void>() })
const line = (cap: Cap<typeof Log>) => cap.line
return Handlers.run(() => typeof line)
`,
  // Returns on one path only: the other gives undefined, which arrives as null.
  "partial.fork": `declare const flag: boolean
if (flag) return 1
`,
  // Returns on one path only, and otherwise falls through to an expression, whose value is the result.
  "fallback.fork": `declare const flag: boolean
if (flag) return 1
"fallback"
`,
  // Top-level types a declare names, hoisted beside it; one naming the program's own value stays inside; a regular
  // expression after a condition, whose brackets mustn't swallow the declare after it.
  "types.fork": `type Ticket = { readonly id: string }
interface Extra {
  readonly n: number
}
declare const ticket: Ticket & Extra
declare const text: string
let hits = 0
if (text.length > 0) /[{(]/.test(text) && hits++
declare const more: number
const Triage = defineEffect("Triage", { label: (_title: string) => returns<"bug" | "feature">() })
type Label = ReturnType<typeof Triage.label>
const label: Label = "bug"
return { id: ticket.id, n: ticket.n + more, hits, label }
`,
  // A standalone guest moved in as it was: its forkscript/globals reference and import leak nothing.
  "migrated.fork": `/// <reference types="forkscript/globals" />
import type {} from "forkscript/globals"

const Log = defineEffect("Log", { line: (_text: string) => returns<void>() })
return typeof Log
`,
  "declare-global.fork": `declare global {
  const leakedFromFork: number
}
return 1
`,
  // Merged declarations of ForkScriptGlobals in a dot-directory.
  ".config/env.d.ts": `export interface ForkScriptGlobals {
  readonly db: { query(sql: string): Promise<Array<{ readonly id: number }>> }
}
export interface ForkScriptGlobals {
  readonly fetch: (url: string) => Promise<string>
}
`,
  "alias-env.d.ts": `type Env = { readonly db: number }
export type ForkScriptGlobals = Env
export interface Unrelated {
  readonly wrong: number
}
`,
  // ForkProgramBrand exists only in types.
  "brand.ts": `import { ForkProgramBrand } from "forkscript/sdk"
console.log(ForkProgramBrand)
`,
  "bunfig.toml": `preload = ["@forkscript/content-mapper/bun"]
`,
}

const mapper = (options?: Record<string, unknown>) => [
  { package: "@forkscript/content-mapper", extensions: [".fork"], ...(options === undefined ? {} : { options }) },
]
const base = {
  strict: true,
  noEmit: true,
  target: "ESNext",
  module: "NodeNext",
  moduleResolution: "NodeNext",
  lib: ["ESNext", "DOM"],
  types: [],
  skipLibCheck: false,
}
const configs: Record<string, object> = {
  // Strict and then some: none of the synthesized code may trip these.
  main: {
    compilerOptions: {
      ...base,
      noUnusedLocals: true,
      noUnusedParameters: true,
      noImplicitReturns: true,
      verbatimModuleSyntax: true,
      erasableSyntaxOnly: true,
    },
    contentMappers: mapper(),
    include: ["types.ts", "flow.fork", "own.fork", "fallback.fork", "types.fork", "migrated.fork", "host.ts"],
  },
  bundler: {
    compilerOptions: { ...base, module: "ESNext", moduleResolution: "Bundler" },
    contentMappers: mapper(),
    include: ["types.ts", "flow.fork", "fallback.fork", "host.ts"],
  },
  declaration: {
    compilerOptions: { ...base, noEmit: false, declaration: true, emitDeclarationOnly: true, outDir: "out/declaration" },
    contentMappers: mapper(),
    include: ["types.ts", "flow.fork", "partial.fork"],
  },
  isolated: {
    compilerOptions: {
      ...base,
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      isolatedDeclarations: true,
      outDir: "out/isolated",
    },
    contentMappers: mapper(),
    include: ["types.ts", "flow.fork"],
  },
  globals: { compilerOptions: base, contentMappers: mapper({ globalsFile: "./env.d.ts" }), include: ["globals.fork"] },
  leak: { compilerOptions: base, contentMappers: mapper(), include: ["types.ts", "flow.fork", "leak.ts"] },
  fetch: { compilerOptions: base, contentMappers: mapper(), include: ["bad-fetch.fork"] },
  type: { compilerOptions: base, contentMappers: mapper(), include: ["bad-type.fork"] },
  export: { compilerOptions: base, contentMappers: mapper(), include: ["bad-export.fork"] },
  noGlobals: { compilerOptions: base, contentMappers: mapper(), include: ["globals.fork"] },
  noSdk: { compilerOptions: base, contentMappers: mapper({ sdkModule: "forkscript-not-installed" }), include: ["flow.fork"] },
  migratedLeak: { compilerOptions: base, contentMappers: mapper(), include: ["migrated.fork", "leak.ts"] },
  // The mapper's error is a syntactic one, after which tsc reports no semantic errors: declaration emit shows instead
  // that the module it checks holds no global.
  declareGlobal: {
    compilerOptions: { ...base, noEmit: false, declaration: true, emitDeclarationOnly: true, outDir: "out/declare-global" },
    contentMappers: mapper(),
    include: ["declare-global.fork"],
  },
  dotGlobals: { compilerOptions: base, contentMappers: mapper({ globalsFile: "./.config/env.d.ts" }), include: ["globals.fork"] },
  aliasGlobals: { compilerOptions: base, contentMappers: mapper({ globalsFile: "./alias-env.d.ts" }), include: ["globals.fork"] },
  brand: { compilerOptions: base, include: ["brand.ts"] },
}

const consumer = await mkdtemp(path.join(tmpdir(), "forkscript-content-mapper-"))
let failures = 0
const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail === "" ? "" : `\n${detail.replace(/^/gm, "    ")}`}`)
  if (!ok) failures++
}

try {
  await Bun.write(
    path.join(consumer, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { forkscript: `file:${forkscriptTarball}`, "@forkscript/content-mapper": `file:${mapperTarball}`, effect },
    }),
  )
  for (const [file, content] of Object.entries(files)) await Bun.write(path.join(consumer, file), content)
  for (const [name, config] of Object.entries(configs)) await Bun.write(path.join(consumer, `tsconfig.${name}.json`), JSON.stringify(config, null, 2))
  await $`npm install --ignore-scripts --no-audit --no-fund`.cwd(consumer).quiet()
  console.log(`tsc ${tsVersion}; consumer project installed from packed tarballs`)

  const typecheck = async (name: string, flags: ReadonlyArray<string> = ["--runExternalCode"]) => {
    const started = performance.now()
    const out = await $`${tsc} -p tsconfig.${name}.json --pretty false ${flags}`.cwd(consumer).nothrow().quiet()
    const output = `${out.stdout}${out.stderr}`.trim()
    return { exitCode: out.exitCode, output, ms: Math.round(performance.now() - started) }
  }

  const main = await typecheck("main")
  check(`main project (strict, noUnused*, noImplicitReturns, verbatimModuleSyntax, erasableSyntaxOnly) passes in ${main.ms}ms`, main.exitCode === 0 && main.output === "", main.output)

  const bundler = await typecheck("bundler")
  check("the same files pass under moduleResolution Bundler", bundler.exitCode === 0 && bundler.output === "", bundler.output)

  const off = await typecheck("main", [])
  check("without --runExternalCode, tsc refuses the mapper (TS18068)", off.exitCode !== 0 && off.output.includes("TS18068"), off.output)

  const declaration = await typecheck("declaration")
  const emitted = await Bun.file(path.join(consumer, "out/declaration/flow.d.fork.ts")).text().catch(() => "")
  check(
    "declaration emit writes flow.d.fork.ts typed with the program's result",
    declaration.exitCode === 0 && emitted.includes("ForkProgram") && emitted.includes('"bug" | "feature"'),
    `${declaration.output}\n${emitted}`.trim(),
  )

  const partial = await Bun.file(path.join(consumer, "out/declaration/partial.d.fork.ts")).text().catch(() => "")
  check(
    "a program that returns on some paths only includes undefined in its result type (null once it crosses)",
    /Promise<1 \| undefined>/.test(partial),
    partial,
  )

  const noSdk = await typecheck("noSdk")
  check(
    "a missing ForkScript SDK is reported rather than ignored",
    noSdk.exitCode !== 0 && noSdk.output.includes("forkscript-not-installed"),
    noSdk.output,
  )

  const isolated = await typecheck("isolated")
  const isolatedEmitted = await Bun.file(path.join(consumer, "out/isolated/flow.d.fork.ts")).text().catch(() => "")
  check(
    "isolatedDeclarations passes, typing the program ForkProgram<Json>",
    isolated.exitCode === 0 && isolated.output === "" && /ForkProgram<__fs_Json>/.test(isolatedEmitted),
    `${isolated.output}\n${isolatedEmitted}`.trim(),
  )

  const globals = await typecheck("globals")
  check("a globalsFile's ForkScriptGlobals types host globals, including an allowed fetch", globals.exitCode === 0 && globals.output === "", globals.output)
  const noGlobals = await typecheck("noGlobals")
  check(
    "without the globalsFile, the same program's db and fetch are errors",
    noGlobals.exitCode !== 0 && noGlobals.output.includes("globals.fork(1,") && noGlobals.output.includes('__ForkScriptForbiddenGlobal<"fetch">'),
    noGlobals.output,
  )

  const leak = await typecheck("leak")
  check(
    "a host .ts file beside a .fork file can't see the guest Effect",
    leak.exitCode !== 0 && /leak\.ts\(1,\d+\): error TS2304: Cannot find name 'Effect'/.test(leak.output) && !leak.output.includes("flow.fork"),
    leak.output,
  )

  const fetchCol = "const page = await ".length + 1
  const fetchError = await typecheck("fetch")
  check(
    `fetch inside a .fork file fails at bad-fetch.fork(2,${fetchCol}) with the forbidden-global type`,
    fetchError.exitCode !== 0 &&
      fetchError.output.includes(`bad-fetch.fork(2,${fetchCol}): error`) &&
      fetchError.output.includes('__ForkScriptForbiddenGlobal<"fetch">'),
    fetchError.output,
  )

  const typeError = await typecheck("type")
  check(
    "a type error inside a .fork file is reported at its .fork line and column",
    typeError.exitCode !== 0 && typeError.output.startsWith("bad-type.fork(2,7): error TS2322"),
    typeError.output,
  )

  const exportError = await typecheck("export")
  check(
    "an export is the mapper's own error, at the export keyword",
    exportError.exitCode !== 0 && exportError.output.includes("bad-export.fork(1,1)") && exportError.output.includes("can't export"),
    exportError.output,
  )

  const migratedLeak = await typecheck("migratedLeak")
  check(
    "a .fork file referencing forkscript/globals leaks no guest Effect into a host .ts file",
    migratedLeak.exitCode !== 0 &&
      /leak\.ts\(1,\d+\): error TS2304: Cannot find name 'Effect'/.test(migratedLeak.output) &&
      !migratedLeak.output.includes("migrated.fork"),
    migratedLeak.output,
  )

  const declareGlobal = await typecheck("declareGlobal")
  const declareGlobalEmitted = await Bun.file(path.join(consumer, "out/declare-global/declare-global.d.fork.ts")).text().catch(() => "")
  check(
    "declare global in a .fork file is the mapper's own error, and the module tsc checks declares no global",
    declareGlobal.exitCode !== 0 &&
      declareGlobal.output.includes("declare-global.fork(1,1): error") &&
      declareGlobal.output.includes("can't declare globals") &&
      declareGlobalEmitted.includes("ForkProgram") &&
      !declareGlobalEmitted.includes("leakedFromFork") &&
      !declareGlobalEmitted.includes("declare global"),
    `${declareGlobal.output}\n${declareGlobalEmitted}`.trim(),
  )

  const dotGlobals = await typecheck("dotGlobals")
  check("a globalsFile in a dot-directory, merging two ForkScriptGlobals declarations, types both globals", dotGlobals.exitCode === 0 && dotGlobals.output === "", dotGlobals.output)

  const aliasGlobals = await typecheck("aliasGlobals")
  check(
    "a ForkScriptGlobals alias is an option error, not the next declaration's members",
    aliasGlobals.exitCode !== 0 && aliasGlobals.output.includes("can't read") && !aliasGlobals.output.includes("wrong"),
    aliasGlobals.output,
  )

  const brand = await typecheck("brand", [])
  check(
    "ForkProgramBrand can't be imported from forkscript/sdk as a value",
    brand.exitCode !== 0 && /brand\.ts\(\d+,\d+\): error/.test(brand.output) && brand.output.includes("ForkProgramBrand"),
    brand.output,
  )
  const sdkValue = await $`node -e ${'import("forkscript/sdk").then((sdk) => console.log("ForkProgramBrand" in sdk))'}`.cwd(consumer).nothrow().quiet()
  check("forkscript/sdk exports no ForkProgramBrand value at run time", sdkValue.stdout.toString().trim() === "false", `${sdkValue.stdout}${sdkValue.stderr}`)

  // The mapper drains its replies before exiting, however large, when its input closes right after the requests.
  const bigContent = `return "${"x".repeat(300_000)}".length`
  const requests = [1, 2, 3].map((id) => ({ jsonrpc: "2.0", id, method: "transform", params: { fileName: "/big.fork", content: bigContent, projectHandle: "?" } }))
  const input = requests.map((request) => {
    const body = JSON.stringify(request)
    return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  })
  const serverPath = path.join(consumer, "node_modules/@forkscript/content-mapper/dist/server.js")
  const drained = Bun.spawnSync(["node", serverPath], { stdin: Buffer.from(input.join("")), stdout: "pipe", stderr: "pipe" })
  const replyIds = [...drained.stdout.toString().matchAll(/"id":(\d+)/g)].map((match) => Number(match[1]))
  check(
    "node runs the mapper server, which writes every large reply before it exits at EOF",
    drained.exitCode === 0 && replyIds.join(",") === "1,2,3" && drained.stdout.length > 900_000,
    `exit ${drained.exitCode}; ${drained.stdout.length} bytes; ids ${replyIds.join(",")}; ${drained.stderr}`,
  )

  const expected = {
    exact: true,
    untyped: true,
    summary: "T-7: bug, feature",
    value: { id: "T-7", labels: ["bug", "feature"], checked: true },
    fallback: "fallback",
  }
  const bun = await $`bun host.ts`.cwd(consumer).nothrow().quiet()
  check(
    "Bun runs host.ts, importing flow.fork through @forkscript/content-mapper/bun (bunfig.toml preload)",
    bun.exitCode === 0 && bun.stdout.toString().trim() === JSON.stringify(expected),
    `${bun.stdout}${bun.stderr}`.trim(),
  )
  const node = await $`node --import @forkscript/content-mapper/node host.ts`.cwd(consumer).nothrow().quiet()
  check(
    "Node runs host.ts, importing flow.fork through @forkscript/content-mapper/node",
    node.exitCode === 0 && node.stdout.toString().trim() === JSON.stringify(expected),
    `${node.stdout}${node.stderr}`.replace(/.*ExperimentalWarning.*\n|.*--trace-warnings.*\n/g, "").trim(),
  )
} finally {
  await rm(consumer, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`${failures} content mapper end-to-end check(s) failed`)
  process.exit(1)
}
console.log("All content mapper end-to-end checks passed")
