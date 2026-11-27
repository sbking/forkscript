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
import { Effect } from "effect"
import { ForkScript, type ForkProgram } from "forkscript"

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false
const exact: Equal<typeof flow, ForkProgram<{ id: string; labels: Array<"bug" | "feature">; checked: boolean }>> = true

const runtime = ForkScript.make()
const res = await runtime.execute(flow, { bindings: { ticket: { id: "T-7", title: "Login fails" } } })
if (!res.ok) throw new Error(res.error.message)
const labels: Array<"bug" | "feature"> = res.value.labels
// @ts-expect-error flow.fork's result has no such field
void res.value.missing
const summary = await Effect.runPromise(Effect.succeed(\`\${res.value.id}: \${labels.join(", ")}\`))
console.log(JSON.stringify({ exact, summary, value: res.value }))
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
    include: ["types.ts", "flow.fork", "own.fork", "host.ts"],
  },
  bundler: {
    compilerOptions: { ...base, module: "ESNext", moduleResolution: "Bundler" },
    contentMappers: mapper(),
    include: ["types.ts", "flow.fork", "host.ts"],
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

  const expected = { exact: true, summary: "T-7: bug, feature", value: { id: "T-7", labels: ["bug", "feature"], checked: true } }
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
