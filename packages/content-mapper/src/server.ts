// The content mapper process TypeScript starts (`typescript.contentMapper.exec` in package.json): JSON-RPC 2.0 over
// stdio with `Content-Length` framing. TypeScript drives it; stdout carries protocol messages only, and anything
// logged goes to stderr.

import { createHandler } from "./handler.js"
import { FrameReader, frame, type Frame } from "./protocol.js"

// Nothing but protocol frames may reach stdout.
for (const level of ["log", "info", "warn", "debug"] as const) console[level] = console.error

let pendingWrites = 0
let exitCode: number | undefined

// Exits once every queued stdout/stderr write has flushed: a pipe's writes can still be queued when stdin ends (or on a
// protocol error), and an abrupt `process.exit` (or a zero-byte write callback in Bun on Linux) can drop buffered bytes.
const maybeExit = () => {
  if (exitCode === undefined || pendingWrites > 0) return
  process.exitCode = exitCode
  process.stdin.pause()
  process.stdin.unref?.()
}

const trackWrite = (stream: NodeJS.WriteStream, data: Uint8Array | string) => {
  pendingWrites += 1
  stream.write(data, () => {
    pendingWrites -= 1
    maybeExit()
  })
}

const write = (bytes: Uint8Array) => trackWrite(process.stdout, bytes)
const log = (message: string) => trackWrite(process.stderr, `${message}\n`)
const handle = createHandler({ write, log })

const exitAfterDrain = (code: number) => {
  exitCode = code
  maybeExit()
}

// The stream can't be read past a frame without a `Content-Length`: answer what came before it, then stop.
const fail = (error: Error) => {
  log(`@forkscript/content-mapper: ${error.message}`)
  process.stdin.removeAllListeners("data")
  process.stdin.pause()
  exitAfterDrain(1)
}

const reader = new FrameReader()
process.stdin.on("data", (chunk: Uint8Array) => {
  let frames: Array<Frame>
  try {
    frames = reader.push(chunk)
  } catch (error) {
    fail(error instanceof Error ? error : new Error(String(error)))
    return
  }
  for (const item of frames) {
    if (item.ok) handle(item.message)
    // The frame's length was known, so the ones after it still count; the bad one gets an error with no id.
    else write(frame({ jsonrpc: "2.0", id: null, error: { code: item.code, message: item.error } }))
  }
  if (reader.failure !== undefined) fail(reader.failure)
})
process.stdin.on("end", () => {
  if (reader.failure === undefined) exitAfterDrain(0)
})
