import { describe, expect, it } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { load } from "../src/loaders/node-hooks.js"
import { forkscript } from "../src/loaders/vite.js"
import { forkModule, isForkFile } from "../src/module.js"

const program = `import type { Ticket } from "./types.js"
declare const ticket: Ticket
const label = \`\${ticket.id}: "\${ticket.title}" 🦀\`
return { label, lines: label.split("\\n").length }
`

describe("runtime loaders", () => {
  it("make a .fork file a module whose default export is its source", async () => {
    expect(forkModule(program)).toBe(`export default ${JSON.stringify(program)};\n`)
    expect([isForkFile("/a/b.fork"), isForkFile("/a/b.fork?raw"), isForkFile("file:///a/b.fork#x"), isForkFile("/a/b.fork.ts")]).toEqual([
      true,
      true,
      true,
      false,
    ])
    const vite = forkscript()
    expect(vite.transform(program, "/src/flow.fork?import")).toEqual({ code: forkModule(program), map: null })
    expect(vite.transform("export {}", "/src/main.ts")).toBeNull()
  })

  it("loads .fork files through the Node hook and defers everything else", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "forkscript-node-hook-"))
    try {
      const file = path.join(dir, "flow.fork")
      await writeFile(file, program)
      const url = pathToFileURL(file).href
      expect(load(`${url}?v=1`, {}, () => "next")).toEqual({ format: "module", shortCircuit: true, source: forkModule(program) })
      expect(load(pathToFileURL(path.join(dir, "main.ts")).href, {}, () => "next")).toBe("next")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("runs an imported .fork file in Bun through the preloaded plugin", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "forkscript-bun-plugin-"))
    try {
      await writeFile(path.join(dir, "flow.fork"), program)
      await writeFile(
        path.join(dir, "main.ts"),
        `import flow from "./flow.fork"
import { ForkScript } from ${JSON.stringify(new URL("../../../src/index.ts", import.meta.url).pathname)}
const res = await ForkScript.make().execute(flow, { bindings: { ticket: { id: "T-1", title: "Login\\nfails" } } })
console.log(JSON.stringify(res))
`,
      )
      const preload = new URL("../src/loaders/bun.ts", import.meta.url).pathname
      const child = Bun.spawnSync([process.execPath, "--preload", preload, path.join(dir, "main.ts")], { cwd: dir })
      expect(child.stderr.toString()).toBe("")
      expect(JSON.parse(child.stdout.toString())).toEqual({
        ok: true,
        value: { label: 'T-1: "Login\nfails" 🦀', lines: 2 },
        metadata: null,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
