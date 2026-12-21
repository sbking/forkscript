export type SqlDialect = "pg" | "mysql" | "sqlite"

/** mysql2 treats a plain Uint8Array as an object. Other drivers accept it directly. */
export function toSqlBytes(bytes: Uint8Array, dialect: SqlDialect): Uint8Array {
  if (dialect === "mysql" && typeof globalThis.Buffer?.from === "function") {
    return globalThis.Buffer.from(bytes)
  }
  return new Uint8Array(bytes)
}

/** Always take ownership of the exact view, including pooled Buffer slices. */
export function fromSqlBytes(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return new Uint8Array(raw)
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw.slice(0))
  if (Array.isArray(raw)) {
    for (const byte of raw) {
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) throw new TypeError("Invalid BLOB byte")
    }
    return new Uint8Array(raw)
  }
  throw new TypeError("Expected a SQL binary value")
}
