import { describe, expect, it } from "bun:test"
import { Effect as Fx } from "effect"
import { ForkScript as EffectForkScript } from "../src/effect/index.js"
import { ForkScript, Runtime, type ForkProgram, type Json, type Jsonify } from "../src/index.js"

// Typed results: `runtime.run` keeps the function's return type, as the JSON it becomes, and `runtime.execute` of a
// `ForkProgram<T>` gives a `Result<T>`. The type assertions are checked by `tsc --noEmit`; the values by running.

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false
const assertType = <T extends true>(_proof?: T) => {}

const runtime = ForkScript.make()

describe("typed results", () => {
  it("types runtime.run's value as the function's return value", async () => {
    const res = await runtime.run(() => ({ count: 2, label: "two" }))
    if (!res.ok) throw new Error(res.error.message)
    if (res.valueTruncated) throw new Error(res.value)
    const count: number = res.value.count
    assertType<Equal<typeof res.value, { count: number; label: string }>>()
    expect(count + 1).toBe(3)
    expect(res).toEqual({ ok: true, value: { count: 2, label: "two" }, metadata: null })
  })

  it("awaits a promise and types the input-taking overload too", async () => {
    const res = await runtime.run(async (_fx, input) => ({ count: input.items.length }), { items: [1, 2, 3] })
    assertType<Equal<typeof res, Runtime.Result<{ count: number }>>>()
    expect(res.ok && !res.valueTruncated && res.value.count).toBe(3)
  })

  it("types execute of a ForkProgram as its result type", async () => {
    const program = "return { count: 1 + 1 }" as ForkProgram<{ count: number }>
    const res = await runtime.execute(program)
    assertType<Equal<typeof res, Runtime.Result<{ count: number }>>>()
    expect(res.ok && !res.valueTruncated && res.value.count).toBe(2)

    // A plain string keeps the default `Result<Json>`.
    const plain = await runtime.execute("return 1")
    assertType<Equal<typeof plain, Runtime.Result>>()
    assertType<Equal<Runtime.Result, Runtime.Result<Json>>>()
    expect(plain).toEqual({ ok: true, value: 1, metadata: null })
  })

  it("types the forkscript/effect runtime the same way", async () => {
    const effectRuntime = EffectForkScript.make()
    const ran = await Fx.runPromise(effectRuntime.run(() => ({ count: 4 })))
    const executed = await Fx.runPromise(effectRuntime.execute("return { count: 5 }" as ForkProgram<{ count: number }>))
    assertType<Equal<typeof ran, Runtime.Result<{ count: number }>>>()
    assertType<Equal<typeof executed, Runtime.Result<{ count: number }>>>()
    expect([ran.ok && !ran.valueTruncated && ran.value.count, executed.ok && !executed.valueTruncated && executed.value.count]).toEqual([4, 5])
  })

  it("projects values the way the run hands them over", async () => {
    // What the VM gives back for each kind of value, next to the type Jsonify gives it.
    const res = await runtime.run(() => ({
      missing: undefined as string | undefined,
      dropped: undefined,
      list: [1, undefined, () => 1] as Array<number | undefined | (() => number)>,
      when: new Date(0),
      tags: new Set(["a"]),
      index: new Map([["a", 1]]),
      error: new Error("boom"),
    }))
    type Value = Extract<typeof res, { ok: true; valueTruncated?: false }>["value"]
    assertType<
      Equal<
        Value,
        {
          missing?: string
          list: Array<number | null>
          when: string | null
          tags: string[]
          index: {}
          error: { name: string; message: string }
        }
      >
    >()
    expect(res).toEqual({
      ok: true,
      value: {
        list: [1, null, null],
        when: "1970-01-01T00:00:00.000Z",
        tags: ["a"],
        index: {},
        error: { name: "Error", message: "boom" },
      },
      metadata: null,
    })

    const nothing = await runtime.run(() => {})
    assertType<Equal<typeof nothing, Runtime.Result<null>>>()
    expect(nothing).toEqual({ ok: true, value: null, metadata: null })

    const unknownValue = await runtime.run((): unknown => 1)
    assertType<Equal<typeof unknownValue, Runtime.Result>>()
  })

  it("keeps JSON types as they are", () => {
    assertType<Equal<Jsonify<{ readonly a: readonly [1, "x"]; b: { c: boolean | null } }>, { readonly a: readonly [1, "x"]; b: { c: boolean | null } }>>()
    assertType<Equal<Jsonify<[number, undefined]>, [number, null]>>()
    assertType<Equal<Jsonify<bigint>, never>>()
    assertType<Equal<Jsonify<any>, Json>>()
    assertType<Equal<Jsonify<string | undefined>, string | null>>()
    // An interface has no index signature, so it isn't `Json` itself, but its projection is.
    interface Point {
      readonly x: number
      readonly y?: number
      move(): void
    }
    // Its method makes it a possible class instance, whose `x` may be a prototype getter that doesn't cross.
    assertType<Equal<Jsonify<Point>, { x?: number; y?: number }>>()
    interface Row {
      readonly id: string
      readonly at?: Date
    }
    assertType<Equal<Jsonify<Row>, { id: string; at?: string | null }>>()
    const asJson: Json = {} as Jsonify<Point>
    expect(asJson).toEqual({})
  })

  it("makes a property optional when it may be left out, and drops one that always is", () => {
    // `JSON.stringify` drops a function or `undefined` from an object, but writes `null` in an array.
    assertType<Equal<Jsonify<{ item: string | (() => void) }>, { item?: string }>>()
    // The VM writes a symbol as `{}`, in an object or not.
    assertType<Equal<Jsonify<{ item: symbol }>, { item: {} }>>()
    assertType<Equal<Jsonify<{ item: number | undefined }>, { item?: number }>>()
    assertType<Equal<Jsonify<{ item: { toJSON(): undefined } }>, {}>>()
    assertType<Equal<Jsonify<{ item: string | { toJSON(): undefined } }>, { item?: string }>>()
    assertType<Equal<Jsonify<{ fn: () => void; n: number }>, { n?: number }>>()
    assertType<Equal<Jsonify<Array<string | (() => void)>>, Array<string | null>>>()
    assertType<Equal<Jsonify<string | (() => void)>, string | null>>()
    // @ts-expect-error a property that may be a function may be missing: it isn't a required `string | null`
    const required: { item: string | null } = {} as Jsonify<{ item: string | (() => void) }>
    void required
  })

  it("hands back what each value actually becomes, typed to match", async () => {
    // Each kind of value the VM serializes specially, crossing in one run, beside the type Jsonify gives it.
    const res = await runtime.run(() => {
      class Temperature {
        celsius = 20
        get fahrenheit() {
          return this.celsius * 1.8 + 32
        }
        describe() {
          return `${this.celsius}C`
        }
      }
      return {
        buffer: Buffer.from("hi"),
        invalid: new Date(Number.NaN),
        valid: new Date(0),
        query: new URLSearchParams({ q: "a b", n: "1" }),
        symbol: Symbol.iterator,
        symbols: [Symbol.iterator],
        temperature: new Temperature(),
      }
    })
    type Value = Extract<typeof res, { ok: true; valueTruncated?: false }>["value"]
    assertType<
      Equal<
        Value,
        {
          buffer: { type: "Buffer"; data: number[] }
          invalid: string | null
          valid: string | null
          query: string
          symbol: {}
          symbols: {}[]
          temperature: { celsius?: number; fahrenheit?: number }
        }
      >
    >()
    expect(res).toEqual({
      ok: true,
      value: {
        buffer: { type: "Buffer", data: [104, 105] },
        invalid: null,
        valid: "1970-01-01T00:00:00.000Z",
        query: "q=a+b&n=1",
        symbol: {},
        symbols: [{}],
        temperature: { celsius: 20 },
      },
      metadata: null,
    })
  })

  it("writes a symbol as {} on both the native fast path and the program walk, as Jsonify says", async () => {
    // A plain object takes the native fast path; a program getter or a toJSON sends it through the prelude walk.
    const fast = await runtime.execute("return { a: 1, s: Symbol.iterator, list: [Symbol.iterator] }")
    const slow = await runtime.execute("return { a: 1, s: Symbol.iterator, list: [Symbol.iterator], get g() { return 2 } }")
    const viaToJSON = await runtime.execute("return { toJSON() { return { a: 1, s: Symbol.iterator, list: [Symbol.iterator] } } }")
    const text = await runtime.execute(`
      const plain = { a: 1, s: Symbol.iterator, list: [Symbol.iterator] }
      const walked = { ...plain, get g() { return 2 } }
      return [JSON.stringify(plain), JSON.stringify(walked), JSON.stringify(Symbol.iterator)]
    `)
    expect(fast).toEqual({ ok: true, value: { a: 1, s: {}, list: [{}] }, metadata: null })
    expect(slow).toEqual({ ok: true, value: { a: 1, s: {}, list: [{}], g: 2 }, metadata: null })
    expect(viaToJSON).toEqual({ ok: true, value: { a: 1, s: {}, list: [{}] }, metadata: null })
    expect(text).toEqual({ ok: true, value: ['{"a":1,"s":{},"list":[{}]}', '{"a":1,"s":{},"list":[{}],"g":2}', "{}"], metadata: null })
    const typed = await runtime.run(() => ({ s: Symbol.iterator, list: [Symbol.iterator] }))
    assertType<Equal<typeof typed, Runtime.Result<{ s: {}; list: {}[] }>>>()
    expect(typed).toEqual({ ok: true, value: { s: {}, list: [{}] }, metadata: null })
  })

  it("marks a value cut short by maxOutputBytes, which is then a string rather than T", async () => {
    const limited = ForkScript.make({ limits: { maxOutputBytes: 32 } })
    const res = await limited.run(() => ({ items: Array.from({ length: 50 }, (_, i) => i) }))
    if (!res.ok) throw new Error(res.error.message)
    // @ts-expect-error until valueTruncated is checked, the value may be the truncation notice
    void res.value.items
    if (res.valueTruncated) {
      assertType<Equal<typeof res.value, string>>()
      expect(res.truncated).toBe(true)
      expect(res.value).toStartWith('{"items":[0,1,2,')
      expect(res.value).toContain("[result truncated:")
    } else {
      throw new Error("expected the value to be cut short")
    }
    // A value that fits keeps its type and has no valueTruncated.
    const small = await limited.run(() => ({ n: 1 }))
    expect(small).toEqual({ ok: true, value: { n: 1 }, metadata: null })
    if (small.ok && !small.valueTruncated) assertType<Equal<typeof small.value, { n: number }>>()
    // Untyped results are unchanged: a truncation notice is JSON too.
    const plain = await limited.execute("return 'x'.repeat(100)")
    if (plain.ok) assertType<Equal<typeof plain.value, Json>>()
  })

  it("keeps the ForkProgram brand out of the SDK's values", async () => {
    const sdk = await import("../src/sdk.js")
    // @ts-expect-error the brand exists only in types, so it isn't a value to import
    expect(sdk.ForkProgramBrand).toBeUndefined()
  })
})
