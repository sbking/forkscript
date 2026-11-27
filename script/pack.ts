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
import { defineEffect } from "forkscript/sdk"
if (typeof defineEffect !== "function") throw new Error("missing sdk export")
const runtime = Runtime.make({ globals: () => ({ double: Host.fn(([n]) => Number(n) * 2) }) })
const result = await runtime.execute("return [await double(21), [1, 2, 3].map((x) => x + 1)]")
if (JSON.stringify(result) !== '{"ok":true,"value":[42,[2,3,4]],"metadata":null}') throw new Error(JSON.stringify(result))
const eff = await runtime.execute(\`
  const Choice = Effect.op("Choice")
  return Effect.handle(() => Effect.perform(Choice, [10, 20]) + 1, {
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

const Branch = defineEffect("Branch", {
  choose: <T>(options: T[]) => returns<T>(),
  prune: (reason: string) => returns<never>(),
})

const exploreAll = Effect.collector(Branch, {
  choose: (options, k) => options.flatMap((option) => k.resume(option)),
  prune: (reason, k) => {
    k.abort(reason)
    return []
  },
})

const outcomes = Handlers.use(exploreAll).run(() => {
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

const Weather = defineEffect("Weather", { tempC: (city: string) => returns<number>() })
const stub = Effect.intercept(Weather, { tempC: (c) => (c === "Denver" ? 18 : 22) })
const k: Continuation<number> | undefined = undefined
const fahrenheit: number = Handlers.use(stub).run((c: string) => (Weather.tempC(c) * 9) / 5 + 32, city)

// The program's result is its last expression.
k === undefined ? fahrenheit : 0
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

const intercepted = await runtime.run(({ defineEffect, returns, Effect, Handlers }: GuestContext, city: string) => {
  const Weather = defineEffect("Weather", { tempC: (c: string) => returns<number>() })
  const stub = Effect.intercept(Weather, { tempC: (c) => (c === "Denver" ? 18 : 22) })
  return Handlers.use(stub).run((c: string) => (Weather.tempC(c) * 9) / 5 + 32, city)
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
  // A host file naming a guest global without importing it: an error, since only guest files opt into them.
  "leak.ts": `import { ForkScript } from "forkscript"
ForkScript.make()
export const leaked = Effect.perform("Nope")
`,
}

const tsconfig = (files: ReadonlyArray<string>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    compilerOptions: {
      ...extra,
      strict: true,
      noEmit: true,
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
  const configs = {
    guests: ["guests/coupons.ts", "guests/weather.ts"],
    host: ["node.d.ts", "host.ts"],
    // Guest files and a host in one program: the host's own `import { Effect }` shadows the guest global.
    together: ["guests/coupons.ts", "guests/weather.ts", "node.d.ts", "host.ts"],
    leak: ["leak.ts"],
  }
  for (const [name, files] of Object.entries(configs)) {
    await Bun.write(path.join(consumer, `tsconfig.${name}.json`), tsconfig(files))
  }
  await $`${tsc} -p tsconfig.guests.json`.cwd(consumer)
  await $`${tsc} -p tsconfig.host.json`.cwd(consumer)
  await $`${tsc} -p tsconfig.together.json`.cwd(consumer)
  const leak = await $`${tsc} -p tsconfig.leak.json`.cwd(consumer).nothrow().quiet()
  if (leak.exitCode === 0 || !leak.stdout.toString().includes("Cannot find name 'Effect'")) {
    throw new Error(`A host file reached the guest Effect global without opting in:\n${leak.stdout}${leak.stderr}`)
  }
  await $`node host.ts`.cwd(consumer)
  await $`bun host.ts`.cwd(consumer)
  await readmeExamples(consumer)
}

// Every TypeScript example in the README, typechecked against the installed package and run by Node and Bun. A block
// whose first line names a file (`// guests/coupons.ts`) is written there for the others to load. A column-0 comment
// right after a statement is the result its last `const x = await ...` must equal, and every runnable block has one.
const readmeExamples = async (consumer: string) => {
  const tsc = path.resolve(import.meta.dir, "../node_modules/.bin/tsc")
  const readme = await Bun.file(path.resolve(import.meta.dir, "../README.md")).text()
  const blocks = [...readme.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((match) => match[1]!)
  const guests: Array<string> = []
  const hosts: Array<string> = []
  const runs: Array<string> = []
  for (const [index, block] of blocks.entries()) {
    const named = /^\/\/ (\S+\.ts)\n/.exec(block)
    if (named) {
      await Bun.write(path.join(consumer, "readme", named[1]!), block)
      guests.push(`readme/${named[1]}`)
      continue
    }
    const file = `readme/example-${index + 1}.ts`
    await Bun.write(path.join(consumer, file), block)
    hosts.push(file)
    const checked = withExpectations(block, `README example ${index + 1}`)
    await Bun.write(path.join(consumer, `readme/checked-${index + 1}.ts`), checked)
    runs.push(`checked-${index + 1}.ts`)
  }
  if (runs.length === 0) throw new Error("Found no README examples")
  // As the README suggests for a folder of guest files: each its own module, still seeing the guest globals.
  await Bun.write(path.join(consumer, "tsconfig.readme-guests.json"), tsconfig(guests, { moduleDetection: "force" }))
  await Bun.write(path.join(consumer, "tsconfig.readme-hosts.json"), tsconfig(["node.d.ts", ...hosts]))
  await $`${tsc} -p tsconfig.readme-guests.json`.cwd(consumer)
  await $`${tsc} -p tsconfig.readme-hosts.json`.cwd(consumer)
  for (const run of runs) {
    await $`node ${run}`.cwd(path.join(consumer, "readme"))
    await $`bun ${run}`.cwd(path.join(consumer, "readme"))
  }
  console.log(`README: ${guests.length} guest file(s) and ${runs.length} examples typechecked and ran under Node and Bun`)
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
