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
