import { fitsBigIntSize, MAX_BIGINT_BITS } from "../../src/runtime/limits.js"

const highBit = 1n << BigInt(MAX_BIGINT_BITS - 1)
const magnitude = highBit | (highBit - 1n)
if (!fitsBigIntSize(magnitude) || !fitsBigIntSize(-magnitude)) throw Error("valid boundary magnitude rejected")
