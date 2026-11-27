import { describe, expect, it } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { FrameReader, frame, type Message } from "../src/protocol.js"

const server = new URL("../src/server.ts", import.meta.url).pathname

// Talks to a real server process over stdio, as TypeScript does, keeping every byte it writes to stdout.
const session = async (messages: ReadonlyArray<unknown>, chunkSize?: number) => {
  const child = Bun.spawn([process.execPath, server], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  const bytes = Buffer.concat(messages.map((message) => frame(message)))
  // Arbitrary chunk boundaries: inside headers, inside multi-byte characters, across messages.
  for (let at = 0; at < bytes.length; at += chunkSize ?? bytes.length) {
    child.stdin.write(bytes.subarray(at, at + (chunkSize ?? bytes.length)))
    await child.stdin.flush()
  }
  child.stdin.end()
  const stdout = new Uint8Array(await new Response(child.stdout).arrayBuffer())
  const stderr = await new Response(child.stderr).text()
  expect(await child.exited).toBe(0)
  const replies = new FrameReader().push(stdout)
  // stdout held nothing but those frames.
  expect(Buffer.concat(replies.map((reply) => frame(reply))).length).toBe(stdout.length)
  return { replies: replies as Array<Message & { result?: any; error?: { code: number; message: string } }>, stderr }
}

describe("content mapper server", () => {
  it("answers initialize, openProject, transform, and closeProject", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "forkscript-mapper-"))
    try {
      const configFileName = path.join(dir, "tsconfig.json")
      await writeFile(path.join(dir, "env.d.ts"), "export interface ForkScriptGlobals {\n  readonly db: { query(sql: string): Promise<unknown> }\n}\n")
      const content = 'console.log("stdout stays clean")\nconst crab = "🦀"\nreturn crab'
      const { replies } = await session(
        [
          { jsonrpc: "2.0", id: 1, method: "initialize", params: { locale: "en", positionEncodings: ["utf-8", "utf-16"] } },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "openProject",
            params: {
              configFileName,
              projectHandle: "p:0",
              options: { globalsFile: "./env.d.ts" },
              compilerOptions: { strict: true },
            },
          },
          { jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 99 } },
          { jsonrpc: "2.0", id: "t", method: "transform", params: { fileName: path.join(dir, "a.fork"), content, projectHandle: "p:0" } },
          { jsonrpc: "2.0", id: 4, method: "closeProject", params: { projectHandle: "p:0" } },
          { jsonrpc: "2.0", id: 5, method: "nope" },
        ],
        7,
      )
      expect(replies.map((reply) => reply.id)).toEqual([1, 2, "t", 4, 5])
      expect(replies[0]!.result).toEqual({ positionEncoding: "utf-16", diagnosticSource: "forkscript" })
      expect(replies[1]!.result.configIdentity).toMatch(/^[0-9a-f]{64}$/)
      expect(replies[1]!.result.watchedFiles).toEqual([path.join(dir, "env.d.ts")])
      expect(replies[1]!.result.optionDiagnostics).toBeUndefined()
      const transformed = replies[2]!.result
      expect(transformed.extension).toBe(".ts")
      expect(transformed.text).toContain('declare const db: __fs_HostGlobals["db"];')
      expect(transformed.text).toContain('from "./env.js";')
      expect(transformed.text).toContain(content)
      expect(replies[3]!.result).toBeNull()
      expect(replies[4]!.error?.code).toBe(-32601)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("always gives a dynamic project an identity, and reports bad options", async () => {
    const { replies } = await session([
      { jsonrpc: "2.0", id: 1, method: "openProject", params: { configFileName: "", projectHandle: "a" } },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "openProject",
        params: { configFileName: "/nowhere/tsconfig.json", projectHandle: "b", options: { globalsFile: 3, target: "deno", extra: 1 } },
      },
    ])
    expect(replies[0]!.result.configIdentity).toMatch(/^[0-9a-f]{64}$/)
    expect(replies[0]!.result.watchedFiles).toEqual([])
    expect(replies[1]!.result.configIdentity).not.toBe(replies[0]!.result.configIdentity)
    expect(replies[1]!.result.optionDiagnostics.map((d: { path: Array<string> }) => d.path)).toEqual([["extra"], ["target"], ["globalsFile"]])
  })

  it("answers a failing request with an error and keeps serving", async () => {
    const { replies, stderr } = await session([
      { jsonrpc: "2.0", id: 1, method: "transform", params: null },
      { jsonrpc: "2.0", id: 2, method: "transform", params: { fileName: "/x.fork", content: "return 1", projectHandle: "?" } },
    ])
    expect(replies[0]!.error?.code).toBe(-32603)
    expect(replies[1]!.result.text).toContain("return 1")
    expect(stderr).toContain("transform failed")
  })

  it("reads frames split anywhere", () => {
    const bytes = Buffer.concat([frame({ id: 1, text: "é🦀" }), frame({ id: 2 })])
    for (let size = 1; size <= bytes.length; size++) {
      const reader = new FrameReader()
      const seen: Array<Message> = []
      for (let at = 0; at < bytes.length; at += size) seen.push(...reader.push(bytes.subarray(at, at + size)))
      expect(seen).toEqual([{ id: 1, text: "é🦀" } as Message, { id: 2 }])
    }
    expect(() => new FrameReader().push(new TextEncoder().encode("Content-Type: x\r\n\r\n{}"))).toThrow("Content-Length")
  })
})
