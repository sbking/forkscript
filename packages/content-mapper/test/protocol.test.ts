import { describe, expect, it } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { FrameReader, frame, type Message } from "../src/protocol.js"

const server = new URL("../src/server.ts", import.meta.url).pathname

// A raw frame around any body, JSON or not.
const rawFrame = (body: string) => {
  const bytes = new TextEncoder().encode(body)
  return Buffer.concat([new TextEncoder().encode(`Content-Length: ${bytes.byteLength}\r\n\r\n`), bytes])
}

// Talks to a real server process over stdio, as TypeScript does, keeping every byte it writes to stdout. A string
// message is sent as a frame's raw body, and bytes as they are.
const session = async (messages: ReadonlyArray<unknown>, chunkSize?: number, exitCode = 0) => {
  const child = Bun.spawn([process.execPath, server], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  const bytes = Buffer.concat(
    messages.map((message) =>
      typeof message === "string" ? rawFrame(message) : message instanceof Uint8Array ? Buffer.from(message) : frame(message),
    ),
  )
  // Arbitrary chunk boundaries: inside headers, inside multi-byte characters, across messages.
  for (let at = 0; at < bytes.length; at += chunkSize ?? bytes.length) {
    child.stdin.write(bytes.subarray(at, at + (chunkSize ?? bytes.length)))
    await child.stdin.flush()
  }
  child.stdin.end()
  const stdout = new Uint8Array(await new Response(child.stdout).arrayBuffer())
  const stderr = await new Response(child.stderr).text()
  expect(await child.exited).toBe(exitCode)
  const replies = new FrameReader().messages(stdout)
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
      for (let at = 0; at < bytes.length; at += size) seen.push(...reader.messages(bytes.subarray(at, at + size)))
      expect(seen).toEqual([{ id: 1, text: "é🦀" } as Message, { id: 2 }])
    }
    expect(() => new FrameReader().push(new TextEncoder().encode("Content-Type: x\r\n\r\n{}"))).toThrow("Content-Length")
  })

  it("reads each frame on its own: a bad body spoils only its own frame", () => {
    const reader = new FrameReader()
    const frames = reader.push(Buffer.concat([frame({ id: 1 }), rawFrame("{not json"), rawFrame("null"), frame({ id: 2 })]))
    expect(frames.map((item) => (item.ok ? item.message.id : item.code))).toEqual([1, -32700, -32600, 2])
    // A header with no length leaves no way to the next frame: the frames before it come first, then the failure.
    const broken = new FrameReader()
    const before = broken.push(Buffer.concat([frame({ id: 3 }), new TextEncoder().encode("X-Nope: 1\r\n\r\n{}"), frame({ id: 4 })]))
    expect(before.map((item) => item.ok && item.message.id)).toEqual([3])
    expect(broken.failure?.message).toContain("Content-Length")
    expect(() => broken.push(new Uint8Array(0))).toThrow("Content-Length")
  })

  it("answers malformed JSON with a parse error and keeps the frames around it", async () => {
    const transform = { jsonrpc: "2.0", id: 2, method: "transform", params: { fileName: "/x.fork", content: "return 1", projectHandle: "?" } }
    const { replies } = await session([{ jsonrpc: "2.0", id: 1, method: "nope" }, "{not json", "[1]", transform])
    expect(replies.map((reply) => [reply.id, reply.error?.code ?? "ok"])).toEqual([
      [1, -32601],
      [null, -32700],
      [null, -32600],
      [2, "ok"],
    ])
    // A frame with no Content-Length ends the session once everything before it is answered.
    const { replies: answered, stderr } = await session(
      [{ jsonrpc: "2.0", id: 3, method: "nope" }, new TextEncoder().encode("X-Nope: 1\r\n\r\n{}"), { jsonrpc: "2.0", id: 4, method: "nope" }],
      undefined,
      1,
    )
    expect(answered.map((reply) => reply.id)).toEqual([3])
    expect(stderr).toContain("Content-Length")
  })

  it("writes every reply before it exits, however much is still queued when its input ends", async () => {
    // Replies far bigger than a pipe's buffer, the input closed right after the requests.
    const content = `const s = "${"x".repeat(400_000)}"\nreturn s.length`
    const requests = [1, 2, 3].map((id) => ({ jsonrpc: "2.0", id, method: "transform", params: { fileName: "/big.fork", content, projectHandle: "?" } }))
    const { replies } = await session(requests)
    expect(replies.map((reply) => reply.id)).toEqual([1, 2, 3])
    expect(replies.every((reply) => reply.result.text.includes(content))).toBe(true)
  })
})
