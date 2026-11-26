// Browser polyfills installed before loading EffScript's VM bundle.
// Adds missing Uint8Array base64/hex helpers (ES2025) and a minimal Node Buffer shim
// if the host browser does not provide them natively.

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const B64URL_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

function bytesToBase64(bytes, urlSafe = false) {
  const alpha = urlSafe ? B64URL_ALPHA : B64_ALPHA
  let out = ""
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    const trip = (b0 << 16) | (b1 << 8) | b2
    out += alpha[(trip >> 18) & 63]
    out += alpha[(trip >> 12) & 63]
    if (i + 1 < bytes.length) out += alpha[(trip >> 6) & 63]
    else if (!urlSafe) out += "="
    if (i + 2 < bytes.length) out += alpha[trip & 63]
    else if (!urlSafe) out += "="
  }
  return out
}

function base64ToBytes(str, urlSafe = false) {
  const clean = String(str).replace(/[\s=]+$/g, "").replace(/\s+/g, "")
  const norm = urlSafe ? clean : clean.replace(/-/g, "+").replace(/_/g, "/")
  const lookup = urlSafe ? B64URL_ALPHA : B64_ALPHA
  const map = new Int16Array(128).fill(-1)
  for (let i = 0; i < lookup.length; i++) map[lookup.charCodeAt(i)] = i
  const rem = norm.length % 4
  if (rem === 1) throw new SyntaxError("Invalid base64 length")
  const outLen = Math.floor((norm.length * 3) / 4)
  const out = new Uint8Array(outLen)
  let p = 0
  for (let i = 0; i < norm.length; i += 4) {
    const c0 = norm.charCodeAt(i)
    const c1 = norm.charCodeAt(i + 1)
    const c2 = i + 2 < norm.length ? norm.charCodeAt(i + 2) : -1
    const c3 = i + 3 < norm.length ? norm.charCodeAt(i + 3) : -1
    const v0 = c0 < 128 ? map[c0] : -1
    const v1 = c1 < 128 ? map[c1] : -1
    if (v0 < 0 || v1 < 0) throw new SyntaxError("Invalid base64 character")
    const v2 = c2 >= 0 ? (c2 < 128 ? map[c2] : -1) : 0
    const v3 = c3 >= 0 ? (c3 < 128 ? map[c3] : -1) : 0
    if ((c2 >= 0 && v2 < 0) || (c3 >= 0 && v3 < 0)) throw new SyntaxError("Invalid base64 character")
    const trip = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    out[p++] = (trip >> 16) & 0xff
    if (c2 >= 0 && p < outLen) out[p++] = (trip >> 8) & 0xff
    if (c3 >= 0 && p < outLen) out[p++] = trip & 0xff
  }
  return out
}

if (typeof Uint8Array.prototype.toBase64 !== "function") {
  Object.defineProperty(Uint8Array.prototype, "toBase64", {
    configurable: true,
    writable: true,
    value: function toBase64(options) {
      return bytesToBase64(this, options?.alphabet === "base64url")
    },
  })
}

if (typeof Uint8Array.fromBase64 !== "function") {
  Object.defineProperty(Uint8Array, "fromBase64", {
    configurable: true,
    writable: true,
    value: function fromBase64(str, options) {
      return base64ToBytes(str, options?.alphabet === "base64url")
    },
  })
}

if (typeof Uint8Array.prototype.toHex !== "function") {
  Object.defineProperty(Uint8Array.prototype, "toHex", {
    configurable: true,
    writable: true,
    value: function toHex() {
      let s = ""
      for (let i = 0; i < this.length; i++) s += this[i].toString(16).padStart(2, "0")
      return s
    },
  })
}

if (typeof Uint8Array.fromHex !== "function") {
  Object.defineProperty(Uint8Array, "fromHex", {
    configurable: true,
    writable: true,
    value: function fromHex(hex) {
      if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
        throw new SyntaxError("Invalid hex string")
      }
      const out = new Uint8Array(hex.length / 2)
      for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
      return out
    },
  })
}

if (typeof globalThis.setImmediate !== "function") {
  if (typeof MessageChannel === "function") {
    const queue = new Map()
    let nextId = 1
    const ch = new MessageChannel()
    ch.port1.onmessage = (e) => {
      const task = queue.get(e.data)
      if (!task) return
      queue.delete(e.data)
      task()
    }
    globalThis.setImmediate = (fn, ...args) => {
      const id = nextId++
      queue.set(id, () => fn(...args))
      ch.port2.postMessage(id)
      return id
    }
    globalThis.clearImmediate = (id) => {
      queue.delete(id)
    }
  } else {
    globalThis.setImmediate = (fn, ...args) => setTimeout(fn, 0, ...args)
    globalThis.clearImmediate = (id) => clearTimeout(id)
  }
}

if (typeof globalThis.Buffer === "undefined") {
  const utf8Enc = new TextEncoder()
  const utf8Dec = new TextDecoder()
  class BrowserBuffer extends Uint8Array {
    static isBuffer(x) {
      return x instanceof BrowserBuffer
    }
    static from(input, encodingOrOffset, length) {
      if (typeof input === "string") {
        const enc = String(encodingOrOffset || "utf8").toLowerCase()
        if (enc === "base64") return new BrowserBuffer(base64ToBytes(input, false))
        if (enc === "base64url") return new BrowserBuffer(base64ToBytes(input, true))
        if (enc === "hex") return new BrowserBuffer(Uint8Array.fromHex(input))
        return new BrowserBuffer(utf8Enc.encode(input))
      }
      if (input instanceof ArrayBuffer) {
        return new BrowserBuffer(new Uint8Array(input, encodingOrOffset || 0, length))
      }
      return new BrowserBuffer(input)
    }
    static alloc(size, fill = 0) {
      const b = new BrowserBuffer(size)
      if (fill) b.fill(Number(fill) & 0xff)
      return b
    }
    static concat(list) {
      const total = list.reduce((s, item) => s + item.byteLength, 0)
      const out = new BrowserBuffer(total)
      let at = 0
      for (const item of list) {
        out.set(item, at)
        at += item.byteLength
      }
      return out
    }
    static byteLength(str, enc = "utf8") {
      return BrowserBuffer.from(str, enc).byteLength
    }
    static compare(a, b) {
      const n = Math.min(a.length, b.length)
      for (let i = 0; i < n; i++) {
        if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
      }
      return a.length === b.length ? 0 : a.length < b.length ? -1 : 1
    }
    toString(enc = "utf8") {
      const norm = String(enc).toLowerCase()
      if (norm === "base64") return bytesToBase64(this, false)
      if (norm === "base64url") return bytesToBase64(this, true)
      if (norm === "hex") return this.toHex()
      return utf8Dec.decode(this)
    }
  }
  globalThis.Buffer = BrowserBuffer
}
