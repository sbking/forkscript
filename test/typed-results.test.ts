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
    const count: number = res.value.count
    assertType<Equal<typeof res.value, { count: number; label: string }>>()
    expect(count + 1).toBe(3)
    expect(res).toEqual({ ok: true, value: { count: 2, label: "two" }, metadata: null })
  })

  it("awaits a promise and types the input-taking overload too", async () => {
    const res = await runtime.run(async (_fx, input) => ({ count: input.items.length }), { items: [1, 2, 3] })
    assertType<Equal<typeof res, Runtime.Result<{ count: number }>>>()
    expect(res.ok && res.value.count).toBe(3)
  })

  it("types execute of a ForkProgram as its result type", async () => {
    const program = "return { count: 1 + 1 }" as ForkProgram<{ count: number }>
    const res = await runtime.execute(program)
    assertType<Equal<typeof res, Runtime.Result<{ count: number }>>>()
    expect(res.ok && res.value.count).toBe(2)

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
    expect([ran.ok && ran.value.count, executed.ok && executed.value.count]).toEqual([4, 5])
  })

  it("projects values the way the run hands them over", async () => {
    // What the VM gives back for each kind of value, next to the type Jsonify gives it.
    const res = await runtime.run(() => ({
      missing: undefined as string | undefined,
      dropped: undefined,
      fn: () => 1,
      list: [1, undefined, () => 1] as Array<number | undefined | (() => number)>,
      when: new Date(0),
      tags: new Set(["a"]),
      index: new Map([["a", 1]]),
      error: new Error("boom"),
    }))
    type Value = typeof res extends Runtime.Result<infer V> ? V : never
    assertType<
      Equal<
        Value,
        {
          missing?: string
          list: Array<number | null>
          when: string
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
    assertType<Equal<Jsonify<Point>, { x: number; y?: number }>>()
    const asJson: Json = {} as Jsonify<Point>
    expect(asJson).toEqual({})
  })
})
