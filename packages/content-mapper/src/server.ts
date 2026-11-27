// The content mapper process TypeScript starts (`typescript.contentMapper.exec` in package.json): JSON-RPC 2.0 over
// stdio with `Content-Length` framing. TypeScript drives it; stdout carries protocol messages only, and anything
// logged goes to stderr.

import { createHandler } from "./handler.js"
import { FrameReader, frame, type Frame } from "./protocol.js"

// Nothing but protocol frames may reach stdout.
for (const level of ["log", "info", "warn", "debug"] as const) console[level] = console.error

const write = (bytes: Uint8Array) => process.stdout.write(bytes)
const handle = createHandler({ write, log: (message) => process.stderr.write(`${message}\n`) })

// Exits once everything written to stdout has been flushed: a pipe's writes can still be queued at EOF (on macOS,
// say), and `process.exit` would drop them.
const exitAfterDrain = (code: number) => {
  process.stdout.write(new Uint8Array(0), () => process.exit(code))
}

// The stream can't be read past a frame without a `Content-Length`: answer what came before it, then stop.
const fail = (error: Error) => {
  process.stderr.write(`@forkscript/content-mapper: ${error.message}\n`)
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
