#!/usr/bin/env bun

import { $ } from "bun"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pack } from "./pack-tarball.js"

const tarball = await pack()
// SAFETY: the manifest pins effect as a dev dependency.
const effect = ((await Bun.file(path.resolve(import.meta.dir, "../package.json")).json()) as {
  devDependencies: Record<string, string>
}).devDependencies.effect

// The README examples must run under Node and Bun once installed from the tarball: the Promise one without effect
// installed, and the Effect one with it.
const promise = `
import { Host, Runtime } from "forkscript"
import { ForkScript } from "forkscript/sdk"
if (typeof ForkScript.make !== "function") throw new Error("missing sdk export")
const runtime = Runtime.make({ globals: () => ({ double: Host.fn(([n]) => Number(n) * 2) }) })
const result = await runtime.execute("return [await double(21), [1, 2, 3].map((x) => x + 1)]")
if (JSON.stringify(result) !== '{"ok":true,"value":[42,[2,3,4]],"metadata":null}') throw new Error(JSON.stringify(result))
const eff = await runtime.execute(\`
  const Choice = Fx.op("Choice")
  return Fx.handle(() => Fx.perform(Choice, [10, 20]) + 1, {
    return(v) { return [v] },
    [Choice](xs, k) { return xs.flatMap((x) => k.resume(x)) },
  })
\`)
if (JSON.stringify(eff) !== '{"ok":true,"value":[11,21],"metadata":null}') throw new Error(JSON.stringify(eff))
`
const withEffect = `
import { Effect } from "effect"
import { Host, Runtime } from "forkscript/effect"
const runtime = Runtime.make({ globals: () => ({ double: Host.fn(([n]) => Effect.succeed(Number(n) * 2)) }) })
const result = await Effect.runPromise(runtime.execute("return await double(21)"))
if (JSON.stringify(result) !== '{"ok":true,"value":42,"metadata":null}') throw new Error(JSON.stringify(result))
`

// TypeScript consumers, typechecked against the packed declarations and then run as `.ts` by Node and Bun (whose
// `fn.toString()` gives `runtime.run` the function's source with its types stripped).
const typed = {
  // A guest program kept in its own file, typed by the opt-in ambient globals and run with `runtime.execute`.
  "guests/coupons.ts": `/// <reference types="forkscript/globals" />

declare const coupons: string[]

const Branch = Fx.define<{
  choose<T>(options: T[]): T
  prune(reason: string): never
}>("Branch")

const exploreAll = Fx.collector(Branch, {
  choose: (options, k) => options.flatMap((option) => k.resume(option)),
  prune: (reason, k) => {
    k.abort(reason)
    return []
  },
})

const outcomes = Fx.use(exploreAll).run(() => {
  const coupon = Branch.choose(coupons)
  if (coupon === "EXPIRED") Branch.prune("expired")
  const total: number = coupon === "SAVE20" ? 80 : 50
  return { coupon, total }
})

// @ts-expect-error -- a ForkScript program returns its result from the top level
return outcomes
`,
  // The same opt-in as a type-only import, which also makes the file a module with its own scope.
  "guests/weather.ts": `import type {} from "forkscript/globals"

declare const city: string

const Weather = Fx.define<{ tempC(city: string): number }>("Weather")
const stub = Fx.intercept(Weather, { tempC: (c) => (c === "Denver" ? 18 : 22) })
const k: Continuation<number> | undefined = undefined
const fahrenheit: number = Fx.use(stub).run((c: string) => (Weather.tempC(c) * 9) / 5 + 32, city)

// The program's result is its last expression.
k === undefined ? fahrenheit : 0
`,
  // Multi-line type-only imports and ambient declarations above a top-level return, beside a template literal holding
  // text that only looks like them: stripped by Node's and Bun's own transpilers when host.ts runs under each.
  "guests/strip.ts": `import type {} from "forkscript/globals"
import type {
  GuestContext,
  Json,
} from "forkscript"

declare const order: {
  readonly items: ReadonlyArray<string>
}

const note = \`
import type {} from "this stays text"
declare const neither: number
\`
const count: Json = order.items.length
const kind = (fx?: GuestContext) => typeof fx

// @ts-expect-error -- a ForkScript program returns its result from the top level
return { note, count, kind: kind() }
`,
  // A host importing Effect from effect beside forkscript and forkscript/effect: no guest global reaches it.
  "host.ts": `import { readFile } from "node:fs/promises"
import { Effect } from "effect"
import { ForkScript, Host, type GuestContext } from "forkscript"
import { ForkScript as EffectForkScript, Host as EffectHost } from "forkscript/effect"

const check = (label: string, actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(label + ": " + JSON.stringify(actual) + " !== " + JSON.stringify(expected))
  }
}

const runtime = ForkScript.make({ globals: () => ({ double: Host.fn(([n]: ReadonlyArray<number>) => n * 2) }) })

const sum = await runtime.run((_fx, input: { readonly items: number[] }) => input.items.reduce((a, b) => a + b, 0), {
  items: [1, 2, 3],
})
check("run with input", sum, { ok: true, value: 6, metadata: null })

const intercepted = await runtime.run(({ Fx }: GuestContext, city: string) => {
  const Weather = Fx.define<{ tempC(city: string): number }>("Weather")
  const stub = Fx.intercept(Weather, { tempC: (c) => (c === "Denver" ? 18 : 22) })
  return Fx.use(stub).run((c: string) => (Weather.tempC(c) * 9) / 5 + 32, city)
}, "Denver")
check("run with intercept", intercepted, { ok: true, value: 64.4, metadata: null })

const coupons = await runtime.execute(await readFile(new URL("./guests/coupons.ts", import.meta.url), "utf8"), {
  bindings: { coupons: ["SAVE20", "HALF_OFF", "EXPIRED"] },
})
check("guest file", coupons, {
  ok: true,
  value: [
    { coupon: "SAVE20", total: 80 },
    { coupon: "HALF_OFF", total: 50 },
  ],
  metadata: null,
})
const weather = await runtime.execute(await readFile(new URL("./guests/weather.ts", import.meta.url), "utf8"), {
  bindings: { city: "Denver" },
})
check("guest module file", weather, { ok: true, value: 64.4, metadata: null })
const stripped = await runtime.execute(await readFile(new URL("./guests/strip.ts", import.meta.url), "utf8"), {
  bindings: { order: { items: ["a", "b"] } },
})
check("guest with multi-line type imports and declarations", stripped, {
  ok: true,
  value: { note: '\\nimport type {} from "this stays text"\\ndeclare const neither: number\\n', count: 2, kind: "undefined" },
  metadata: null,
})

// Typechecked only: a function that takes an input needs one.
const _typeOnly = () => {
  // @ts-expect-error the input is missing
  void runtime.run<number>((_fx, n) => n.toFixed())
  // @ts-expect-error the input is missing
  void runtime.run((_fx, n: number) => n.toFixed())
}

const effectRuntime = EffectForkScript.make({
  globals: () => ({ triple: EffectHost.fn(([n]: ReadonlyArray<number>) => Effect.succeed(n * 3)) }),
})
const tripled = await Effect.runPromise(effectRuntime.run(async (_fx, n: number) => await triple(n), 14))
check("forkscript/effect run", tripled, { ok: true, value: 42, metadata: null })

declare const triple: (n: number) => Promise<number>
`,
  // The one Node API the host uses, declared here rather than installing @types/node.
  "node.d.ts": `declare module "node:fs/promises" {
  export function readFile(path: URL, encoding: "utf8"): Promise<string>
}
`,
  // Emit inferred wrappers without a local Runtime import. Their declarations have to name Result publicly.
  "wrappers.ts": `import { ForkScript, type ForkProgram } from "forkscript/sdk"
import { ForkScript as EffectForkScript } from "forkscript/effect"
export const run = (source: ForkProgram<{ n: number }>) => ForkScript.make().execute(source)
export const task = (source: string) => EffectForkScript.make().execute(source)
`,
  // A host file naming a guest global without importing it: an error, since only guest files opt into them.
  "leak.ts": `import { ForkScript } from "forkscript"
ForkScript.make()
export const leaked = Fx.perform("Nope")
`,
}

const tsconfig = (files: ReadonlyArray<string>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    compilerOptions: {
      noEmit: true,
      ...extra,
      strict: true,
      target: "ESNext",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      lib: ["ESNext", "DOM"],
      types: [],
      skipLibCheck: false,
      erasableSyntaxOnly: true,
    },
    files,
  })

const typecheck = async (consumer: string) => {
  const tsc = path.resolve(import.meta.dir, "../node_modules/.bin/tsc")
  for (const [file, content] of Object.entries(typed)) await Bun.write(path.join(consumer, file), content)
  // As the README says to set up a project: guest files under their own tsconfig.json, host files under another.
  const configs = {
    guests: ["guests/coupons.ts", "guests/weather.ts", "guests/strip.ts"],
    host: ["node.d.ts", "host.ts"],
    leak: ["leak.ts"],
    // A guest file and a host file in one program: `declare global` reaches every file in it, which is why guest
    // files need their own tsconfig.json.
    shared: ["guests/coupons.ts", "leak.ts"],
  }
  for (const [name, files] of Object.entries(configs)) {
    await Bun.write(path.join(consumer, `tsconfig.${name}.json`), tsconfig(files))
  }
  await $`${tsc} -p tsconfig.guests.json`.cwd(consumer)
  await $`${tsc} -p tsconfig.host.json`.cwd(consumer)
  await Bun.write(
    path.join(consumer, "tsconfig.wrappers.json"),
    tsconfig(["wrappers.ts"], { noEmit: false, declaration: true, emitDeclarationOnly: true }),
  )
  await $`${tsc} -p tsconfig.wrappers.json`.cwd(consumer)
  const leak = await $`${tsc} -p tsconfig.leak.json`.cwd(consumer).nothrow().quiet()
  if (leak.exitCode === 0 || !leak.stdout.toString().includes("Cannot find name 'Fx'")) {
    throw new Error(`A host file reached the guest Fx global without opting in:\n${leak.stdout}${leak.stderr}`)
  }
  const shared = await $`${tsc} -p tsconfig.shared.json`.cwd(consumer).nothrow().quiet()
  if (shared.exitCode !== 0) {
    throw new Error(`Expected the guest globals to reach a host file in the same program, as the README warns:\n${shared.stdout}`)
  }
  await $`node host.ts`.cwd(consumer)
  await $`bun host.ts`.cwd(consumer)
  await readmeExamples(consumer)
}

// Every TypeScript example in the README (a ```ts or ```typescript fence), typechecked against the installed package
// and run by Node and Bun. A block whose first line names a file (`// guests/coupons.ts`) is written there for the
// others to load, and must be: each one is swapped for a program that throws, and some example must then fail with
// that error. A column-0 comment right after a statement is the result its last `const x = await ...` must equal, and
// every other runnable block has one.
const readmeExamples = async (consumer: string) => {
  const tsc = path.resolve(import.meta.dir, "../node_modules/.bin/tsc")
  const readme = await Bun.file(path.resolve(import.meta.dir, "../README.md")).text()
  const blocks = fencedBlocks(readme).filter((block) => block.language === "ts" || block.language === "typescript")
  const guests: Array<{ readonly file: string; readonly name: string; readonly code: string }> = []
  const hosts: Array<string> = []
  const runs: Array<{ readonly file: string; readonly code: string }> = []
  for (const [index, { code }] of blocks.entries()) {
    const named = /^\/\/ (\S+\.ts)\n/.exec(code)
    if (named) {
      await Bun.write(path.join(consumer, "readme", named[1]!), code)
      guests.push({ file: `readme/${named[1]}`, name: named[1]!, code })
      continue
    }
    const file = `readme/example-${index + 1}.ts`
    await Bun.write(path.join(consumer, file), code)
    hosts.push(file)
    const checked = withExpectations(code, `README example ${index + 1}`)
    await Bun.write(path.join(consumer, `readme/checked-${index + 1}.ts`), checked)
    runs.push({ file: `checked-${index + 1}.ts`, code })
  }
  if (runs.length === 0) throw new Error("Found no README examples")
  // As the README suggests for a folder of guest files: each its own module, still seeing the guest globals.
  await Bun.write(
    path.join(consumer, "tsconfig.readme-guests.json"),
    tsconfig(
      guests.map((guest) => guest.file),
      { moduleDetection: "force" },
    ),
  )
  await Bun.write(path.join(consumer, "tsconfig.readme-hosts.json"), tsconfig(["node.d.ts", ...hosts]))
  await $`${tsc} -p tsconfig.readme-guests.json`.cwd(consumer)
  await $`${tsc} -p tsconfig.readme-hosts.json`.cwd(consumer)
  const dir = path.join(consumer, "readme")
  for (const run of runs) {
    await $`node ${run.file}`.cwd(dir)
    await $`bun ${run.file}`.cwd(dir)
  }
  // A guest block counts as run only when an example really loads and runs it.
  for (const guest of guests) {
    const loaders = runs.filter((run) => run.code.includes(guest.name))
    if (loaders.length === 0) throw new Error(`README guest file ${guest.name} is never loaded by an example`)
    const sentinel = `README guest sentinel: ${guest.name}`
    await Bun.write(path.join(consumer, guest.file), `throw new Error(${JSON.stringify(sentinel)})\n`)
    for (const runtime of ["node", "bun"]) {
      const outputs = await Promise.all(
        loaders.map(async (run) => {
          const out = await $`${runtime} ${run.file}`.cwd(dir).nothrow().quiet()
          return out.exitCode !== 0 && `${out.stdout}${out.stderr}`.includes(sentinel)
        }),
      )
      if (!outputs.some(Boolean)) throw new Error(`No README example ran ${guest.name} under ${runtime}`)
    }
    await Bun.write(path.join(consumer, guest.file), guest.code)
  }
  console.log(
    `README: ${guests.length} guest file(s) and ${runs.length} examples typechecked and ran under Node and Bun, and every guest file was loaded`,
  )
}

// The fenced code blocks of a Markdown document (CommonMark): an opening run of three or more backticks or tildes
// indented at most three spaces, whose info string's first word is the language, closed by a run of the same
// character at least as long (or by the end of the document). The opening fence's indentation is taken off each line.
const fencedBlocks = (markdown: string): Array<{ readonly language: string; readonly code: string }> => {
  const lines = markdown.split(/\r?\n/)
  const blocks: Array<{ readonly language: string; readonly code: string }> = []
  for (let at = 0; at < lines.length; at++) {
    const open = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[at]!)
    if (open === null) continue
    const [, indent, fence, info] = open as unknown as [string, string, string, string]
    if (fence[0] === "`" && info.includes("`")) continue
    const close = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*$`)
    const body: Array<string> = []
    for (at++; at < lines.length && !close.test(lines[at]!); at++) {
      body.push(lines[at]!.replace(new RegExp(`^ {0,${indent.length}}`), ""))
    }
    blocks.push({ language: info.trim().split(/\s+/)[0]!.toLowerCase(), code: `${body.join("\n")}\n` })
  }
  return blocks
}

const withExpectations = (block: string, label: string): string => {
  const lines = block.split("\n")
  const out: Array<string> = []
  let latest: string | undefined
  let checks = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    out.push(line)
    const declared = /^const (\w+) = await\b/.exec(line)
    if (declared) latest = declared[1]
    const previous = lines[i - 1]
    if (!line.startsWith("//") || previous === undefined || previous.trim() === "" || previous.startsWith("//")) continue
    const comment: Array<string> = []
    for (; i < lines.length && lines[i]!.startsWith("//"); i++) comment.push(lines[i]!.replace(/^\/\/ ?/, ""))
    i--
    out.push(...lines.slice(i - comment.length + 2, i + 1))
    const expected = comment.join("\n")
    try {
      new Function(`return (${expected})`)
    } catch {
      throw new Error(`${label}: the comment after line ${i - comment.length + 1} isn't a result:\n${expected}`)
    }
    if (latest === undefined) throw new Error(`${label}: a result comment follows no \`const x = await ...\``)
    out.push(`__expect(${latest}, (${expected}), ${JSON.stringify(`${label}, ${latest}`)})`)
    checks++
  }
  if (checks === 0) throw new Error(`${label} shows no result to check`)
  return `${out.join("\n")}
import { isDeepStrictEqual as __equal } from "node:util"
function __expect(actual: unknown, expected: unknown, where: string) {
  if (!__equal(actual, expected)) throw new Error(where + ": " + JSON.stringify(actual) + " !== " + JSON.stringify(expected))
  console.log("ok", where)
}
`
}

const consume = async (dependencies: Record<string, string>, program: string, check?: (consumer: string) => Promise<void>) => {
  const consumer = await mkdtemp(path.join(tmpdir(), "forkscript-"))
  try {
    await Bun.write(path.join(consumer, "package.json"), JSON.stringify({ private: true, type: "module", dependencies }))
    await Bun.write(path.join(consumer, "example.mjs"), program)
    await $`npm install --ignore-scripts --no-audit --no-fund`.cwd(consumer)
    if (!("effect" in dependencies) && (await Bun.file(path.join(consumer, "node_modules/effect/package.json")).exists())) {
      throw new Error("effect was installed without being asked for")
    }
    await $`node example.mjs`.cwd(consumer)
    await $`bun example.mjs`.cwd(consumer)
    await check?.(consumer)
  } finally {
    await rm(consumer, { recursive: true, force: true })
  }
}

await consume({ forkscript: `file:${tarball}` }, promise)
await consume({ forkscript: `file:${tarball}`, effect }, withEffect, typecheck)
