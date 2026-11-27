// Authenticated, encrypted continuation envelopes (encrypt-then-MAC), keyed by a runtime secret.
//
// Continuation bytes (`k.toBytes()` in a program, and a `Host.effect` continuation's `toBytes()`) carry bytecode and a
// VM object graph, including the unguessable capability keys of lexical effect operations. Restoring them is only sound
// for bytes a trusted runtime wrote, and reading them must not hand a holder those capabilities, so every envelope is
// encrypted and then authenticated with keys derived from the runtime's continuation key (a random per-runtime secret by
// default, or the host's `continuationKey` so processes that share it can move continuations between them):
//
//   envelope = MAGIC ("FRKSEAL1", 8 bytes) || nonce (16 random bytes) || tag (32) || ciphertext
//   ciphertext = payload XOR SHA-256-CTR(encKey, nonce)
//   tag = HMAC-SHA256(macKey, MAGIC || domain || nonce || ciphertext)
//
// `encKey` and `macKey` are domain-separated HMACs of the continuation key. `openSealed` copies the bytes it is given,
// checks the tag over that private copy in constant time, and only then decrypts, so tampered or foreign bytes are
// refused before anything is decrypted or parsed, and a caller (or a shared buffer) mutating its view afterwards can't
// change what was authenticated.
//
// SHA-256 is implemented here, synchronously and without platform modules, because a program serializes and restores
// continuations in the middle of a VM step.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
])

const IV = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])

/** One SHA-256 compression of the 64-byte block at `block` in `view` into the state `h`, using `w` as scratch. */
const compress = (h: Uint32Array, w: Uint32Array, view: DataView, block: number): void => {
  for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4)
  for (let i = 16; i < 64; i++) {
    const a = w[i - 15]!
    const b = w[i - 2]!
    const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)
    const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10)
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0
  }
  let a = h[0]!
  let b = h[1]!
  let c = h[2]!
  let d = h[3]!
  let e = h[4]!
  let f = h[5]!
  let g = h[6]!
  let hh = h[7]!
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
    const ch = (e & f) ^ (~e & g)
    const t1 = (hh + S1 + ch + K[i]! + w[i]!) | 0
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
    const maj = (a & b) ^ (a & c) ^ (b & c)
    const t2 = (S0 + maj) | 0
    hh = g
    g = f
    f = e
    e = (d + t1) | 0
    d = c
    c = b
    b = a
    a = (t1 + t2) | 0
  }
  h[0] = (h[0]! + a) | 0
  h[1] = (h[1]! + b) | 0
  h[2] = (h[2]! + c) | 0
  h[3] = (h[3]! + d) | 0
  h[4] = (h[4]! + e) | 0
  h[5] = (h[5]! + f) | 0
  h[6] = (h[6]! + g) | 0
  h[7] = (h[7]! + hh) | 0
}

/** SHA-256 of the concatenation of `parts`. */
export const sha256 = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0
  for (const part of parts) total += part.byteLength
  const padded = new Uint8Array((((total + 9 + 63) >>> 6) << 6) >>> 0)
  let at = 0
  for (const part of parts) {
    padded.set(part, at)
    at += part.byteLength
  }
  padded[total] = 0x80
  const view = new DataView(padded.buffer)
  const bits = total * 8
  view.setUint32(padded.length - 8, Math.floor(bits / 0x100000000))
  view.setUint32(padded.length - 4, bits >>> 0)
  const h = Uint32Array.from(IV)
  const w = new Uint32Array(64)
  for (let block = 0; block < padded.length; block += 64) compress(h, w, view, block)
  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i]!)
  return out
}

/** HMAC-SHA256 (RFC 2104) of the concatenation of `parts` under `key`. */
export const hmacSha256 = (key: Uint8Array, ...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const block = new Uint8Array(64)
  block.set(key.byteLength > 64 ? sha256(key) : key)
  const inner = new Uint8Array(64)
  const outer = new Uint8Array(64)
  for (let i = 0; i < 64; i++) {
    inner[i] = block[i]! ^ 0x36
    outer[i] = block[i]! ^ 0x5c
  }
  return sha256(outer, sha256(inner, ...parts))
}

/** A private copy of `bytes`'s exact view: never aliases the caller's buffer (unlike Node's `Buffer#slice`). */
const ownCopy = (bytes: Uint8Array): Uint8Array => {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

/** A runtime's continuation key, as bytes: the host's `continuationKey`, or a fresh random 256-bit secret. */
export const continuationKeyBytes = (key: Uint8Array | string | undefined): Uint8Array => {
  if (key === undefined) return crypto.getRandomValues(new Uint8Array(32))
  const bytes = typeof key === "string" ? new TextEncoder().encode(key) : key instanceof Uint8Array ? ownCopy(key) : undefined
  if (bytes === undefined || bytes.byteLength === 0) {
    throw new RangeError("continuationKey must be a non-empty string or Uint8Array.")
  }
  return bytes
}

const MAGIC = new Uint8Array([0x46, 0x52, 0x4b, 0x53, 0x45, 0x41, 0x4c, 0x31]) // "FRKSEAL1"
const NONCE_BYTES = 16
const TAG_BYTES = 32
const NONCE_AT = MAGIC.byteLength
const TAG_AT = NONCE_AT + NONCE_BYTES
const HEADER_BYTES = TAG_AT + TAG_BYTES

/** Bytes a sealed envelope adds to its payload. */
export const SEAL_OVERHEAD = HEADER_BYTES

const encoder = new TextEncoder()
const ENC_LABEL = encoder.encode("forkscript-seal-v1 encryption\0")
const MAC_LABEL = encoder.encode("forkscript-seal-v1 authentication\0")
const domainBytes = (domain: string) => encoder.encode(`${domain}\0`)

/** The encryption and authentication keys derived from a continuation key. */
const deriveKeys = (key: Uint8Array) => ({ encKey: hmacSha256(key, ENC_LABEL), macKey: hmacSha256(key, MAC_LABEL) })

/**
 * `input` XOR the SHA-256-CTR keystream for `encKey` (32 bytes) and `nonce` (16 bytes): keystream block `i` is
 * SHA-256(encKey || nonce || i as 32-bit big-endian), a single compression of one fixed-layout padded block.
 */
const ctrXor = (encKey: Uint8Array, nonce: Uint8Array, input: Uint8Array): Uint8Array => {
  const out = new Uint8Array(input.byteLength)
  const block = new Uint8Array(64)
  block.set(encKey, 0)
  block.set(nonce, 32)
  block[52] = 0x80
  const view = new DataView(block.buffer)
  view.setUint32(60, 52 * 8)
  const h = new Uint32Array(8)
  const w = new Uint32Array(64)
  for (let at = 0, counter = 0; at < input.byteLength; at += 32, counter++) {
    view.setUint32(48, counter)
    h.set(IV)
    compress(h, w, view, 0)
    const end = Math.min(32, input.byteLength - at)
    for (let i = 0; i < end; i++) out[at + i] = input[at + i]! ^ ((h[i >>> 2]! >>> (24 - 8 * (i & 3))) & 0xff)
  }
  return out
}

const tagOf = (macKey: Uint8Array, domain: string, nonce: Uint8Array, ciphertext: Uint8Array) =>
  hmacSha256(macKey, MAGIC, domainBytes(domain), nonce, ciphertext)

/** Encrypts and seals `payload` for `domain` (what kind of envelope it is, so one kind can't be passed off as another). */
export const seal = (key: Uint8Array, domain: string, payload: Uint8Array): Uint8Array =>
  sealWithNonce(key, domain, payload, crypto.getRandomValues(new Uint8Array(NONCE_BYTES)))

/**
 * `seal` with a given nonce instead of a fresh random one: deterministic, for conformance vectors that pin the wire
 * format byte for byte. A nonce must never be reused with the same key outside of such a vector.
 */
export const sealWithNonce = (key: Uint8Array, domain: string, payload: Uint8Array, nonce: Uint8Array): Uint8Array => {
  if (nonce.byteLength !== NONCE_BYTES) throw new RangeError(`A seal nonce is ${NONCE_BYTES} bytes.`)
  const { encKey, macKey } = deriveKeys(key)
  const ciphertext = ctrXor(encKey, nonce, payload)
  const out = new Uint8Array(HEADER_BYTES + ciphertext.byteLength)
  out.set(MAGIC, 0)
  out.set(nonce, NONCE_AT)
  out.set(tagOf(macKey, domain, nonce, ciphertext), TAG_AT)
  out.set(ciphertext, HEADER_BYTES)
  return out
}

/**
 * The decrypted payload of an envelope `seal` made with `key` for `domain`, or a description of why it is refused: not
 * an envelope, or not authenticated by this key (tampered, or sealed by a runtime with another key). The payload is a
 * fresh buffer the caller owns; nothing is decrypted unless the tag over a private copy of `bytes` checks out.
 */
export const openSealed = (
  key: Uint8Array,
  domain: string,
  bytes: Uint8Array,
): { readonly ok: true; readonly payload: Uint8Array } | { readonly ok: false; readonly reason: string } => {
  const own = ownCopy(bytes)
  if (own.byteLength < HEADER_BYTES) return { ok: false, reason: "not a sealed continuation envelope." }
  for (let i = 0; i < MAGIC.byteLength; i++) {
    if (own[i] !== MAGIC[i]) return { ok: false, reason: "not a sealed continuation envelope." }
  }
  const { encKey, macKey } = deriveKeys(key)
  const nonce = own.subarray(NONCE_AT, TAG_AT)
  const ciphertext = own.subarray(HEADER_BYTES)
  const expected = tagOf(macKey, domain, nonce, ciphertext)
  let diff = 0
  for (let i = 0; i < TAG_BYTES; i++) diff |= expected[i]! ^ own[TAG_AT + i]!
  if (diff !== 0) {
    return {
      ok: false,
      reason: "authentication failed (the bytes were tampered with, or sealed by a runtime with another continuation key).",
    }
  }
  return { ok: true, payload: ctrXor(encKey, nonce, ciphertext) }
}
