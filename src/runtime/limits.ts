import { rangeError } from "./model.js"

// The timeout only fires between interpreter steps, so a single built-in must not be able to materialize an
// unbounded value. These bound what one call may build; programs cannot reach such sizes any other way.

/** Longest string a built-in or operator may produce. */
export const MAX_STRING_LENGTH = 1 << 24
/** Longest array a built-in may create or grow to. */
export const MAX_ARRAY_LENGTH = 10_000_000
/** Most promises that may be pending at once. */
export const MAX_PENDING_PROMISES = 10_000
/** Deepest nesting a value may have when it crosses to or from the host. */
export const MAX_VALUE_DEPTH = 32

/** Most bits a BigInt may have. Past about a million bits, one multiplication, division or decimal conversion can take tens of milliseconds. */
export const MAX_BIGINT_BITS = 1 << 20
const MAX_BIGINT_SHIFT = BigInt(MAX_BIGINT_BITS)
// Fast-path guard stays well below WebKit/JavaScriptCore's 2^20-bit BigInt allocation ceiling
// (materializing `1n << 1048576n` at module load throws RangeError in Safari/WebKit).
const FAST_BIGINT_BOUND = 1n << 1024n
const NEG_FAST_BIGINT_BOUND = -FAST_BIGINT_BOUND

export const fitsBigIntSize = (value: bigint): boolean => {
  if (value < FAST_BIGINT_BOUND && value > NEG_FAST_BIGINT_BOUND) return true
  return ((value < 0n ? -value : value) >> MAX_BIGINT_SHIFT) === 0n
}

export const checkBigIntSize = (value: bigint): bigint => {
  if (!fitsBigIntSize(value)) throw rangeError("Maximum BigInt size exceeded")
  return value
}

export const checkStringLength = (length: number): void => {
  if (length > MAX_STRING_LENGTH) throw rangeError("Invalid string length")
}

export const checkArrayLength = (length: number): void => {
  if (length > MAX_ARRAY_LENGTH) throw rangeError("Invalid array length")
}
