import { describe, expect, it } from "bun:test"
import { Host, Runtime } from "../src/index.js"

// Multi-shot continuations keep each shot's state its own: what a native loop or a prelude function collects while the
// shot runs (under `isolate: false` too), the ArrayBuffer a typed array makes on first use, a view whose buffer refers
// back to it, and the modules the run caches.

const rt = Runtime.make()

const run = async (code: string, runtime: Runtime = rt): Promise<unknown> => {
  const out = await runtime.execute(code)
  if (!out.ok) throw new Error(`Program failed (${out.error.kind}): ${out.error.message}`)
  return out.value
}

// A handler that resumes twice, keeps the first shot's result while the second runs, and reports whether it changed.
const twoShots = `
  const Choose = Fx.op("Choose")
  const both = {
    [Choose](opts, k) {
      const first = k.resume(opts[0])
      const before = JSON.stringify(first)
      const second = k.resume(opts[1])
      return { first, second, kept: JSON.stringify(first) === before }
    },
  }
  const pick = (x) => (x === 2 ? Fx.perform(Choose, [7, 8]) : x)
  function* gen() { yield 1; yield Fx.perform(Choose, [7, 8]); yield 3 }
`

describe.each([false, true])("a native loop's result per shot (isolate: %p)", (isolate) => {
  const shots = (body: string) => run(`${twoShots}\nreturn Fx.handle(() => ${body}, both, { isolate: ${isolate} })`)
  const cases: ReadonlyArray<readonly [string, string, unknown, unknown]> = [
    ["map", `[1, 2, 3].map((x) => (x === 2 ? Fx.perform(Choose, [7, 8]) : x * 10))`, [10, 7, 30], [10, 8, 30]],
    ["filter", `[1, 2, 3].filter((x) => x !== 2 || Fx.perform(Choose, [true, false]))`, [1, 2, 3], [1, 3]],
    ["flatMap", `[1, 2, 3].flatMap((x) => (x === 2 ? [Fx.perform(Choose, [7, 8]), 0] : [x]))`, [1, 7, 0, 3], [1, 8, 0, 3]],
    ["Array.from an array", `Array.from([1, 2, 3], pick)`, [1, 7, 3], [1, 8, 3]],
    ["Array.from a Set", `Array.from(new Set([1, 2, 3]), pick)`, [1, 7, 3], [1, 8, 3]],
    ["Array.from an array-like", `Array.from({ length: 3, 0: 1, 1: 2, 2: 3 }, pick)`, [1, 7, 3], [1, 8, 3]],
    ["Array.from a generator", `Array.from(gen())`, [1, 7, 3], [1, 8, 3]],
    ["sort", `[3, 1, 2].sort((a, b) => (a + b === 3 ? Fx.perform(Choose, [-1, 1]) * (a - b) : a - b)).slice()`, [2, 1, 3], [1, 2, 3]],
    ["toSorted", `[3, 1, 2].toSorted((a, b) => (a + b === 3 ? Fx.perform(Choose, [-1, 1]) * (a - b) : a - b))`, [2, 1, 3], [1, 2, 3]],
    [
      "nested map",
      `[1, 2].map((x) => [10, 20].map((y) => (x === 1 && y === 20 ? Fx.perform(Choose, [7, 8]) : x * y)))`,
      [[10, 7], [20, 40]],
      [[10, 8], [20, 40]],
    ],
    [
      "Object.groupBy",
      `Object.groupBy([1, 2, 3, 4], (x) => (x === 3 ? Fx.perform(Choose, ["odd", "even"]) : x % 2 ? "odd" : "even"))`,
      { odd: [1, 3], even: [2, 4] },
      { odd: [1], even: [2, 3, 4] },
    ],
    [
      "Map.groupBy",
      `(() => {
        const groups = Map.groupBy([1, 2, 3, 4], (x) => (x === 3 ? Fx.perform(Choose, ["odd", "even"]) : x % 2 ? "odd" : "even"))
        return [...groups]
      })()`,
      [["odd", [1, 3]], ["even", [2, 4]]],
      [["odd", [1]], ["even", [2, 3, 4]]],
    ],
    ["Iterator.prototype.toArray", `gen().toArray()`, [1, 7, 3], [1, 8, 3]],
    ["new Set", `(() => { const s = new Set(gen()); return [...s] })()`, [1, 7, 3], [1, 8, 3]],
    ["Object.fromEntries", `Object.fromEntries([["a", 1], ["b", 2], ["c", 3]].values().map(([k, v]) => [k, pick(v)]))`, { a: 1, b: 7, c: 3 }, { a: 1, b: 8, c: 3 }],
    ["Uint8Array map", `Array.from(new Uint8Array([1, 2, 3]).map(pick))`, [1, 7, 3], [1, 8, 3]],
    ["Uint8Array.from", `Array.from(Uint8Array.from(gen()))`, [1, 7, 3], [1, 8, 3]],
    ["for...of", `(() => { let s = ""; for (const x of new Set([1, 2, 3])) s += pick(x); return s })()`, "173", "183"],
  ]
  for (const [name, body, first, second] of cases) {
    it(name, async () => {
      expect(await shots(body)).toEqual({ first, second, kept: true })
    })
  }
})

describe("a lazily made ArrayBuffer", () => {
  // Made when `.buffer` is first read, it belongs to its array's world, not to the world that read it first.
  const identity = (isolate: boolean, nested: boolean) => `
    const Choose = Fx.op("Choose")
    const all = { [Choose](opts, k) { return opts.map((o) => k.resume(o)) } }
    const outer = new Uint8Array(4)
    const body = (bytes) => () => {
      const saved = bytes.buffer
      const view = new DataView(bytes.buffer)
      const c = Fx.perform(Choose, [1, 2, 3])
      return [saved === bytes.buffer, view.buffer === bytes.buffer, view.buffer === saved]
    }
    return ${nested}
      ? Fx.handle(() => Fx.handle(body(new Uint8Array(4)), all, { isolate: ${isolate} }), {}, { isolate: ${isolate} })
      : Fx.handle(body(outer), all, { isolate: ${isolate} })`

  for (const isolate of [true, false]) {
    for (const nested of [false, true]) {
      it(`keeps one identity in every shot (isolate: ${isolate}, ${nested ? "an outer handler's" : "the run's"} array)`, async () => {
        expect(await run(identity(isolate, nested))).toEqual([
          [true, true, true],
          [true, true, true],
          [true, true, true],
        ])
      })
    }
  }

  it("is copied with its array when a shot copies the array", async () => {
    expect(
      await run(`
        const Choose = Fx.op("Choose")
        return Fx.handle(() => {
          const bytes = new Uint8Array(4)
          const c = Fx.perform(Choose, [1, 2])
          new DataView(bytes.buffer).setUint8(0, c)
          return [bytes[0], bytes.buffer === bytes.buffer]
        }, { [Choose](opts, k) { return opts.map((o) => k.resume(o)) } })
      `),
    ).toEqual([
      [1, true],
      [2, true],
    ])
  })
})

describe("a view whose buffer refers back to it", () => {
  // The buffer's property names the view: each shot has one copy of the view, whichever of the two it reaches first.
  const backReference = (order: string) => `
    const Choose = Fx.op("Choose")
    return Fx.handle(() => {
      ${order}
      view.buffer.owner = view
      bytes.buffer.owner = bytes
      lazy.buffer.owner = lazy
      buf.buffer.owner = buf
      const c = Fx.perform(Choose, [1, 2, 3])
      view.setUint8(0, c)
      return [
        view.buffer.owner === view,
        bytes.buffer.owner === bytes,
        lazy.buffer.owner === lazy,
        buf.buffer.owner === buf,
        view.buffer.owner.getUint8(0),
      ]
    }, { [Choose](opts, k) { return opts.map((o) => k.resume(o)) } })`
  const shots = [
    [true, true, true, true, 1],
    [true, true, true, true, 2],
    [true, true, true, true, 3],
  ]

  it("clones once when the view is reached first", async () => {
    expect(
      await run(
        backReference(`
          const view = new DataView(new ArrayBuffer(8))
          const bytes = new Uint8Array(new ArrayBuffer(4))
          const lazy = new Uint8Array(4)
          const buf = Buffer.alloc(4)`),
      ),
    ).toEqual(shots)
  })

  it("clones once when the buffer is reached first", async () => {
    expect(
      await run(
        backReference(`
          const buffers = [new ArrayBuffer(8), new ArrayBuffer(4)]
          const view = new DataView(buffers[0])
          const bytes = new Uint8Array(buffers[1])
          const lazy = new Uint8Array(4)
          const buf = Buffer.alloc(4)`),
      ),
    ).toEqual(shots)
  })
})

describe("a module the run caches", () => {
  const modules = (isolate: boolean) => `
    const Choose = Fx.op("Choose")
    return Fx.handle(() => {
      const url = require("url")
      const util = require("node:util")
      const lib = require("lib")
      Fx.perform(Choose, [1, 2])
      return [url === require("url"), util === require("util"), lib === require("lib"), url.URL === URL]
    }, { [Choose](opts, k) { return opts.map((o) => k.resume(o)) } }, { isolate: ${isolate} })`
  const runtime = Runtime.make({ globals: () => ({ lib: { version: 1, double: Host.fn(([n]) => (n as number) * 2) } }) })

  for (const isolate of [true, false]) {
    it(`is the one module in every shot (isolate: ${isolate})`, async () => {
      expect(await run(modules(isolate), runtime)).toEqual([
        [true, true, true, true],
        [true, true, true, true],
      ])
    })
  }
})
