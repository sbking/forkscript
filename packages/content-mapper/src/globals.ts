// The globals a `.fork` program sees at compile time, matched to what ForkScript's confined VM gives it at run time.

/** ForkScript's guest built-ins, declared in every `.fork` file's scope. */
export const GUEST_BUILTINS: ReadonlyArray<string> = ["defineEffect", "returns", "Effect", "Handlers", "Continuation"]

/**
 * Host globals the VM doesn't have (or, for `Function` and `require`, has only in a form a program shouldn't reach
 * for), shadowed in every `.fork` file by a value whose type names the problem. A program may still declare its own
 * variable of the same name. `Symbol` is restricted to its well-known symbols rather than shadowed.
 */
export const FORBIDDEN_GLOBALS: ReadonlyArray<string> = [
  // Dynamic code
  "eval", "Function",
  // Network and web I/O
  "fetch", "Request", "Response", "XMLHttpRequest", "WebSocket", "EventSource", "FormData", "Blob", "File", "FileReader",
  "ReadableStream", "WritableStream", "TransformStream", "CompressionStream", "DecompressionStream", "AbortController",
  "AbortSignal",
  // Host runtimes and ways out to the host's global scope
  "process", "Bun", "Deno", "global", "globalThis", "window", "self", "document", "navigator", "location", "history",
  "screen", "localStorage", "sessionStorage", "indexedDB", "caches", "performance", "alert", "confirm", "prompt",
  "importScripts",
  // Timers and host schedulers
  "setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "clearImmediate", "queueMicrotask",
  "requestAnimationFrame", "cancelAnimationFrame", "requestIdleCallback", "cancelIdleCallback",
  // Workers and messaging
  "Worker", "SharedWorker", "ServiceWorker", "BroadcastChannel", "MessageChannel", "MessagePort",
  // CommonJS module scope: a `.fork` program imports its modules (`import { URL } from "url"`) instead
  "require", "module", "exports", "__dirname", "__filename",
  // Language and host intrinsics the VM doesn't implement
  "Proxy", "Reflect", "WeakRef", "FinalizationRegistry", "SharedArrayBuffer", "Atomics", "Intl", "WebAssembly",
  "DataView", "Int8Array", "Int16Array", "Int32Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array",
  "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
]

/** Where the VM runs: it has `Buffer` only on a host that does (Node and Bun). */
export type Target = "node" | "bun" | "browser"

/** The globals to shadow for a project: the defaults, by target, plus `forbid`, minus `allow` and the host's own. */
export const forbiddenGlobals = (options: {
  readonly target?: Target | undefined
  readonly allow?: ReadonlyArray<string> | undefined
  readonly forbid?: ReadonlyArray<string> | undefined
  readonly provided?: ReadonlyArray<string> | undefined
}): Array<string> => {
  const names = new Set([...FORBIDDEN_GLOBALS, ...(options.target === "browser" ? ["Buffer"] : []), ...(options.forbid ?? [])])
  for (const name of [...(options.allow ?? []), ...(options.provided ?? []), ...GUEST_BUILTINS]) names.delete(name)
  return [...names]
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

/** Whether `name` can be declared as a variable. */
export const isIdentifier = (name: string): boolean => IDENTIFIER.test(name)
