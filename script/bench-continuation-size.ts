import { deflateRawSync, inflateRawSync } from "node:zlib"
import { Runtime } from "../src/index.js"
import { openSealed, seal } from "../src/runtime/seal.js"

const key = crypto.getRandomValues(new Uint8Array(32))
const domain = "forkscript-continuation-v1"
const runtime = Runtime.make({ continuationKey: key })
const rules = Array.from({ length: 32 }, (_, tile) => `case ${tile}: return (position + ${tile}) % 64`).join("\n")
const guest = `const pause = Effect.op("pause")
function move(position, tile) { switch (tile) { ${rules} } }
return Effect.handle(() => {
  const actors = [{ position: 1 }, { position: 3 }]
  for (let turn = 0; turn < 12; turn++) {
    const actor = actors[turn % 2]
    actor.position = move(actor.position, Effect.perform(pause))
  }
  return actors
}, { [pause](_, k) { return Array.from(k.toBytes()) } })`
const result = await runtime.execute(guest)
if (!result.ok || !Array.isArray(result.value)) throw Error(JSON.stringify(result))
const bytes = Uint8Array.from(result.value as number[])
const opened = openSealed(key, domain, bytes)
if (!opened.ok) throw Error(opened.reason)
const compressed = deflateRawSync(opened.payload)
const prototype = seal(key, "benchmark-only:deflate", compressed)
const restored = openSealed(key, "benchmark-only:deflate", prototype)
if (!restored.ok || !inflateRawSync(restored.payload, { maxOutputLength: 2 ** 21 }).equals(opened.payload)) {
  throw Error("compressed payload did not round-trip")
}
console.log({ sealed: bytes.length, deflatedThenSealed: prototype.length })
