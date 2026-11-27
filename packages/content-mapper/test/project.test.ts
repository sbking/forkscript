import { describe, expect, it } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { globalNames as vmGlobalNames } from "../../../src/index.js"
import { FORBIDDEN_GLOBALS, forbiddenGlobals } from "../src/globals.js"
import { globalNames, openProject, transformOptions } from "../src/project.js"
import { VERSION } from "../src/version.js"

describe("projects", () => {
  it("reads the names a globals file's ForkScriptGlobals declares", () => {
    expect(
      globalNames(`import type { Row } from "./db.js"
export interface ForkScriptGlobals {
  readonly db: { query(sql: string): Promise<Row[]> }
  slack?: { post(channel: string, text: string): Promise<void> }
  "fetch": (url: string) => Promise<string>
  log(message: string): void
}
interface Other { nope: 1 }
`),
    ).toEqual(["db", "slack", "fetch", "log"])
    expect(globalNames("export type ForkScriptGlobals = { a: 1; b: { c: 2 } }")).toEqual(["a", "b"])
    expect(globalNames("interface ForkScriptGlobals { a: 1 }")).toBeUndefined()
    // An interface declared more than once has every declaration's properties.
    expect(
      globalNames(`export interface ForkScriptGlobals {
  readonly db: number
}
interface Unrelated { other: 1 }
export interface ForkScriptGlobals {
  fetch(url: string): Promise<string>
  db: number
}
`),
    ).toEqual(["db", "fetch"])
    // An alias of another type can't be read: never the members of whatever declaration comes next.
    expect(globalNames("type Env = { a: 1 }\nexport type ForkScriptGlobals = Env\ninterface Next { wrong: 1 }")).toBeUndefined()
    expect(globalNames("export type ForkScriptGlobals = Pick<Env, 'a'>;\nexport interface Next { wrong: 1 }")).toBeUndefined()
  })

  it("explains a ForkScriptGlobals it can't read, and imports a globals file in a dot-directory relatively", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "forkscript-project-"))
    try {
      const configFileName = path.join(dir, "tsconfig.json")
      await Bun.write(path.join(dir, "alias.d.ts"), "type Env = { a: 1 }\nexport type ForkScriptGlobals = Env\n")
      await Bun.write(path.join(dir, ".config", "env.d.ts"), "export interface ForkScriptGlobals { db: number }\n")
      const alias = openProject({ configFileName, projectHandle: "p", options: { globalsFile: "./alias.d.ts" } })
      expect(alias.result.optionDiagnostics?.[0]?.messageText).toContain("can't read")
      expect(alias.project.globals?.names).toEqual([])
      const dotted = openProject({ configFileName, projectHandle: "p", options: { globalsFile: "./.config/env.d.ts" } })
      expect(transformOptions(dotted.project, path.join(dir, "a.fork")).hostGlobals?.specifier).toBe("./.config/env.js")
      expect(transformOptions(dotted.project, path.join(dir, "flows", "a.fork")).hostGlobals?.specifier).toBe("../.config/env.js")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("tells apart projects whose globals files match but live in different places, and watches an absolute one", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "forkscript-project-"))
    try {
      const source = "export interface ForkScriptGlobals { db: number }\n"
      await Bun.write(path.join(dir, "a", "env.d.ts"), source)
      await Bun.write(path.join(dir, "b", "env.d.ts"), source)
      const open = (configFileName: string, globalsFile: string) =>
        openProject({ configFileName, projectHandle: "p", options: { globalsFile } })
      const a = open(path.join(dir, "a", "tsconfig.json"), "./env.d.ts")
      const b = open(path.join(dir, "b", "tsconfig.json"), "./env.d.ts")
      expect(a.result.configIdentity).not.toBe(b.result.configIdentity)
      // No tsconfig.json: an absolute globals file is still read and watched.
      const absolute = path.join(dir, "a", "env.d.ts")
      const inferred = open("", absolute)
      expect(inferred.result.watchedFiles).toEqual([absolute])
      expect(inferred.project.globals).toEqual({ file: absolute, names: ["db"] })
      // A missing file is watched too, so creating it re-checks the project.
      const missing = open(path.join(dir, "tsconfig.json"), "./later.d.ts")
      expect(missing.result.watchedFiles).toEqual([path.join(dir, "later.d.ts")])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("hashes everything a transform depends on, and watches the globals file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "forkscript-project-"))
    try {
      const configFileName = path.join(dir, "tsconfig.json")
      const env = path.join(dir, "src", "env.d.ts")
      await Bun.write(env, "export interface ForkScriptGlobals { db: number }\n")
      const open = (options: unknown, compilerOptions = {}) =>
        openProject({ configFileName, projectHandle: "p", options, compilerOptions })
      const first = open({ globalsFile: "./src/env.d.ts" })
      expect(first.result).toEqual({ configIdentity: first.result.configIdentity, watchedFiles: [env] })
      expect(first.project.globals).toEqual({ file: env, names: ["db"] })
      expect(open({ globalsFile: "./src/env.d.ts" }).result.configIdentity).toBe(first.result.configIdentity)
      expect(open({ globalsFile: "./src/env.d.ts" }, { isolatedDeclarations: true }).result.configIdentity).not.toBe(
        first.result.configIdentity,
      )
      await writeFile(env, "export interface ForkScriptGlobals { db: number; cache: number }\n")
      const changed = open({ globalsFile: "./src/env.d.ts" })
      expect(changed.result.configIdentity).not.toBe(first.result.configIdentity)
      expect(transformOptions(changed.project, path.join(dir, "flows", "a.fork")).hostGlobals).toEqual({
        specifier: "../src/env.js",
        names: ["db", "cache"],
      })
      expect(open({ globalsFile: "./missing.d.ts" }).result.optionDiagnostics?.[0]?.messageText).toContain("doesn't exist")
      expect(open({ allowGlobals: ["fetch", "not a name"] }).result.optionDiagnostics?.[0]?.path).toEqual(["allowGlobals", 1])
      expect(open({ allowGlobals: ["fetch"] }).project.forbidden).not.toContain("fetch")
      expect(open({ target: "browser" }).project.forbidden).toContain("Buffer")
      expect(open({}).project.forbidden).not.toContain("Buffer")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("shadows only what the VM lacks or a program shouldn't reach for", () => {
    // The VM binds these; every other forbidden name is absent from it.
    const vmHas = FORBIDDEN_GLOBALS.filter((name) => vmGlobalNames.has(name))
    expect(vmHas.sort()).toEqual(["Function", "require"])
    expect(forbiddenGlobals({ forbid: ["custom"], allow: ["eval"] })).toContain("custom")
    expect(forbiddenGlobals({ allow: ["eval"] })).not.toContain("eval")
  })

  it("keeps its version in step with package.json", async () => {
    const pkg = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as { version: string }
    expect(VERSION).toBe(pkg.version)
  })
})
