// The content mapper process TypeScript starts (`typescript.contentMapper.exec` in package.json): JSON-RPC 2.0 over
// stdio with `Content-Length` framing. TypeScript drives it; stdout carries protocol messages only, and anything
// logged goes to stderr.

import { createHandler } from "./handler.js"
import { FrameReader, type Message } from "./protocol.js"

// Nothing but protocol frames may reach stdout.
for (const level of ["log", "info", "warn", "debug"] as const) console[level] = console.error

const handle = createHandler({
  write: (bytes) => process.stdout.write(bytes),
  log: (message) => process.stderr.write(`${message}\n`),
})
const reader = new FrameReader()
process.stdin.on("data", (chunk: Uint8Array) => {
  let messages: Array<Message>
  try {
    messages = reader.push(chunk)
  } catch (error) {
    process.stderr.write(`@forkscript/content-mapper: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
  for (const message of messages) handle(message)
})
process.stdin.on("end", () => process.exit(0))
