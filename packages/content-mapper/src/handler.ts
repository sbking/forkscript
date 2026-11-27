// Answers TypeScript's content mapper requests: `initialize`, `openProject`, `transform`, and `closeProject`.

import { defaultProject, openProject, transformOptions, type Project } from "./project.js"
import {
  frame,
  type InitializeParams,
  type Message,
  type OpenProjectParams,
  type TransformParams,
} from "./protocol.js"
import { transformFork } from "./transform.js"

/** Where the handler writes its framed responses, and logs what goes wrong. */
export type Channel = {
  readonly write: (bytes: Uint8Array) => void
  readonly log: (message: string) => void
}

/** Handles one message, or answers nothing for a notification. */
export const createHandler = (channel: Channel): ((message: Message) => void) => {
  const projects = new Map<string, Project>()
  const respond = (id: Message["id"], result: unknown) => channel.write(frame({ jsonrpc: "2.0", id, result }))
  const reject = (id: Message["id"], code: number, message: string) =>
    channel.write(frame({ jsonrpc: "2.0", id, error: { code, message } }))

  return (message) => {
    const { id, method } = message
    // A notification (no id) never gets an answer; TypeScript sends none the mapper needs to act on.
    if (id === undefined || id === null) return
    try {
      switch (method) {
        case "initialize": {
          const params = (message.params ?? {}) as InitializeParams
          const encodings = params.positionEncodings ?? ["utf-16"]
          if (!encodings.includes("utf-16")) {
            reject(id, -32602, "@forkscript/content-mapper reports positions in UTF-16 code units, which the host doesn't accept.")
            return
          }
          respond(id, { positionEncoding: "utf-16", diagnosticSource: "forkscript" })
          return
        }
        case "openProject": {
          const params = message.params as OpenProjectParams
          const opened = openProject(params)
          projects.set(params.projectHandle, opened.project)
          respond(id, opened.result)
          return
        }
        case "transform": {
          const params = message.params as TransformParams
          const project = projects.get(params.projectHandle) ?? defaultProject
          respond(id, transformFork(params.content, transformOptions(project, params.fileName)))
          return
        }
        case "closeProject": {
          projects.delete((message.params as { readonly projectHandle: string }).projectHandle)
          respond(id, null)
          return
        }
        default:
          reject(id, -32601, `Unknown method '${String(method)}'.`)
      }
    } catch (error) {
      channel.log(`@forkscript/content-mapper: ${method} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
      reject(id, -32603, error instanceof Error ? error.message : String(error))
    }
  }
}
