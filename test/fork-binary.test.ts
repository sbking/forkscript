import { describe, expect, test } from "bun:test"
import { Runtime } from "../src/index.js"

const run = async (code: string) => {
  const result = await Runtime.make().execute(code)
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

// Keep this oracle independent of the runtime's tables. Uint8Array is the Bytes specialization.
const kinds = [
  ["Int8Array", 1],
  ["Uint8Array", 1],
  ["Uint8ClampedArray", 1],
  ["Int16Array", 2],
  ["Uint16Array", 2],
  ["Int32Array", 4],
  ["Uint32Array", 4],
  ["Float16Array", 2],
  ["Float32Array", 4],
  ["Float64Array", 8],
  ["BigInt64Array", 8],
  ["BigUint64Array", 8],
] as const

const choose = `
  const Pick = Fx.op("Pick")
  const both = { [Pick](_, k) { return [k.resume(7), k.clone().resume(9)] } }`

for (const isolate of [true, false]) {
  describe(`binary memory across shots (isolate ${isolate})`, () => {
    for (const [name, width] of kinds) {
      const kind = `
        const Kind = ${name}
        const n = value => ${name.startsWith("Big") ? "BigInt(value)" : "value"}
        const w = Kind.BYTES_PER_ELEMENT`
      test(`${name} keeps a single backing store, offsets, cyclic properties and descriptors`, async () => {
        const code = `${choose}${kind}
          const shots = Fx.handle(() => {
            const memory = new ArrayBuffer(w * 6)
            const view = new Kind(memory, w * 2, 3)
            const alias = view.subarray(1, 3)
            const bytes = new Uint8Array(memory, w * 2, w * 3)
            const buf = Buffer.from(memory, w * 2, w * 3)
            const dv = new DataView(memory, w * 2, w * 3)
            memory.owner = view
            Object.defineProperty(view, "peer", { value: alias, writable: false })
            view[1] = n(3)
            const x = Fx.perform(Pick)
            const before = Number(alias[0])
            alias[0] = n(x)
            const a = Number(view[1])
            view.set(view.subarray(0, 2), 1)
            view.copyWithin(0, 2)
            const b = Number(view[0])
            buf[0] = 17
            const viaBuffer = dv.getUint8(0)
            dv.setUint8(0, x)
            return { view, memory, out: [before, a, b, viaBuffer, buf[0], bytes[0],
              view instanceof Kind, alias instanceof Kind, Buffer.isBuffer(buf), Buffer.isBuffer(buf.subarray(1)),
              view.length, view.byteOffset, alias.byteOffset, alias.length, dv.byteLength,
              [view, alias, bytes, buf, dv].every(v => v.buffer === memory), memory.owner === view,
              view.peer === alias, Object.getOwnPropertyDescriptor(view, "peer").writable] }
          }, both, { isolate: ${isolate} })
          return [shots[0].view === shots[1].view, shots[0].memory === shots[1].memory, ...shots.map(s => s.out)]`
        const shot = (before: number, n: number) =>
          [before, n, n, 17, n, n, true, true, true, true, 3, 2 * width, 3 * width, 2, 3 * width, true, true, true, false]
        expect(await run(code)).toEqual([!isolate, !isolate, shot(3, 7), shot(isolate ? 3 : 0, 9)])
      })

      test(`${name} first materialized by a nested handler belongs to its original world`, async () => {
        const code = `${choose}${kind}
          return Fx.handle(() => {
            const outer = new Kind(4)
            const out = Fx.handle(() => {
              const saved = outer.buffer
              const inner = new Kind(saved, w, 2)
              const dv = new DataView(saved)
              const x = Fx.perform(Pick)
              const before = Number(inner[0])
              inner[0] = n(x)
              return [before, Number(outer[1]), saved === outer.buffer, inner.buffer === saved, dv.buffer === saved]
            }, both, { isolate: ${isolate} })
            return [out, Number(outer[1])]
          }, {})`
        expect(await run(code)).toEqual([[[0, 7, true, true, true], [7, 9, true, true, true]], 9])
      })

      test(`${name} keeps exclusive allocations and callback state through a comparator capture`, async () => {
        const code = `${choose}${kind}
          const xs = Fx.handle(() => {
            const a = new Kind([n(3), n(1), n(4), n(2)])
            let dir = 0
            const sorted = a.toSorted((x, y) => {
              if (!dir) dir = Fx.perform(Pick) === 7 ? 1 : -1
              return dir * Number(x - y)
            })
            return [sorted, a]
          }, both, { isolate: ${isolate} })
          return [xs.map(([sorted, a]) => [sorted.join(), sorted instanceof Kind, a.join()]),
            xs[0][0] === xs[1][0], xs[0][1] === xs[1][1]]`
        expect(await run(code)).toEqual([
          [["1,2,3,4", true, "3,1,4,2"], ["4,3,2,1", true, "3,1,4,2"]], false, !isolate,
        ])
      })
    }
  })
}

test("a view first in the graph survives guest export with its aliases and raw NaN payload", async () => {
  const code = `
    const Pick = Fx.op("Pick")
    return Fx.handle(() => {
      const view = new Float64Array(2)
      const bytes = new DataView(view.buffer)
      bytes.setBigUint64(0, 0x7ff800000000002an, true)
      const lazy = view.slice()
      const alias = view.subarray(1)
      view.buffer.owner = view
      const x = Fx.perform(Pick)
      alias[0] = x
      return [view.buffer.owner === view, view.buffer === alias.buffer, view[1],
        new DataView(lazy.buffer).getBigUint64(0, true).toString(16)]
    }, { [Pick](_, k) {
      const bytes = k.toBytes()
      const copy = Continuation.fromBytes(bytes)
      return [k.resume(4), copy.resume(6), copy.resume(8)]
    } })`
  expect(await run(code)).toEqual([4, 6, 8].map(x => [true, true, x, "7ff800000000002a"]))
})
