import "./polyfills.js"
import { Host, Runtime, fromBytes, toBytes } from "./vendor/effscript.js"
import { stripTypeScriptBrowser } from "./vendor/ts-strip.js"

export { Host, Runtime, fromBytes, toBytes, stripTypeScriptBrowser }

const textDecoder = new TextDecoder()

/**
 * Creates a browser-native EffScript runtime with browser-side TypeScript stripping enabled.
 */
export function createBrowserEffScript(options = {}) {
  const continuationKey = options.continuationKey ?? crypto.getRandomValues(new Uint8Array(32))
  const runtime = Runtime.make({
    ...options,
    continuationKey,
    typescript: false,
  })

  const prepare = (code) => (typeof code === "string" ? stripTypeScriptBrowser(code) : code)

  return {
    continuationKey,
    execute: (code, executeOptions) => runtime.execute(prepare(code), executeOptions),
    program: (code, programOptions) => runtime.program(prepare(code), programOptions),
    compile: (code) => runtime.compile(prepare(code)),
    resume: (state) => runtime.resume(state),
    resumeContinuation: (bytes, value, runOptions) => runtime.resumeContinuation(bytes, value, runOptions),
    throwContinuation: (bytes, error, runOptions) => runtime.throwContinuation(bytes, error, runOptions),
    abortContinuation: (bytes, reason, runOptions) => runtime.abortContinuation(bytes, reason, runOptions),
  }
}

export function toHexSlice(bytes, limit = bytes.length) {
  const slice = bytes.subarray(0, limit)
  let out = ""
  for (let i = 0; i < slice.length; i++) out += slice[i].toString(16).padStart(2, "0")
  return out
}

export function toBase64Url(bytes) {
  return bytes.toBase64({ alphabet: "base64url" })
}

export function fromBase64Url(token) {
  return Uint8Array.fromBase64(token, { alphabet: "base64url" })
}

/**
 * Inspects the public EFFSEAL2 envelope layout:
 *   [0..8)   MAGIC ("EFFSEAL2")
 *   [8..24)  16-byte random CTR nonce
 *   [24..56) 32-byte HMAC-SHA256 authentication tag
 *   [56..)   SHA-256-CTR encrypted continuation graph & bytecode refs
 */
export function inspectSealedEnvelope(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 56) {
    return { valid: false, totalBytes: bytes?.byteLength ?? 0 }
  }
  const magic = textDecoder.decode(bytes.subarray(0, 8))
  const nonce = bytes.subarray(8, 24)
  const tag = bytes.subarray(24, 56)
  const ciphertext = bytes.subarray(56)
  return {
    valid: magic === "EFFSEAL2",
    magic,
    magicHex: toHexSlice(bytes.subarray(0, 8)),
    nonceHex: toHexSlice(nonce),
    tagHex: toHexSlice(tag),
    ciphertextPreviewHex: toHexSlice(ciphertext, 32),
    ciphertextBytes: ciphertext.byteLength,
    totalBytes: bytes.byteLength,
    base64Url: toBase64Url(bytes),
  }
}

export function flipOneBit(bytes, offset = Math.max(56, bytes.byteLength - 4)) {
  const copy = bytes.slice()
  const idx = Math.min(copy.byteLength - 1, Math.max(0, offset))
  copy[idx] ^= 0x01
  return { bytes: copy, flippedOffset: idx }
}
