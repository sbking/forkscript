import { describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Cause, Context, Effect as Fx, Exit } from "effect"
import { ForkScript as EffectForkScript, Host as EffectHost } from "../src/effect/index.js"
import { ForkScript, Host, Runtime, type GuestContext, type Json } from "../src/index.js"
import { guestSourceProgram, privatePrefix } from "../src/runtime/guest-function.js"
import { blankTopLevelTypeDeclarations, topLevelTypeDeclarations, topLevelValueImports } from "../src/typescript.js"

// `runtime.run(fn, input, options)`: guest code written as an ordinary function in a host file, typechecked and
// highlighted as TypeScript, whose source runs confined in the VM.

const runtime = ForkScript.make()

const valueOf = (result: Runtime.Result) => {
  if (!result.ok) throw new Error(`Program failed (${result.error.kind}): ${result.error.message}`)
  return result.value
}

// Runs `source` as if it were a function's own source text: what a host that keeps annotations in `toString` gives.
// `runtime.run` reads the source synchronously, so `Function.prototype.toString` is only replaced for that moment.
const runSource = (target: Runtime.Runtime, source: string, input?: number): Promise<Runtime.Result> => {
  const stand = () => undefined
  const original = Function.prototype.toString
  Function.prototype.toString = function (this: Function) {
    return this === stand ? source : original.call(this)
  }
  try {
    return input === undefined ? target.run(stand) : target.run(stand as (fx: GuestContext, n: number) => unknown, input)
  } finally {
    Function.prototype.toString = original
  }
}

describe("runtime.run", () => {
  it("runs a function with no parameters", async () => {
    expect(await runtime.run(() => 1 + 2)).toEqual({ ok: true, value: 3, metadata: null })
  })

  it("passes input as a JSON copy and keeps the caller's own bindings", async () => {
    const input = { items: [1, 2, 3], label: "sum" }
    const result = await runtime.run((_fx, { items, label }) => `${label}=${items.reduce((a, b) => a + b, 0)}`, input)
    expect(valueOf(result)).toBe("sum=6")

    // The input is copied in: mutating it inside the VM leaves the host's object alone.
    const mutated = await runtime.run((_fx, box) => {
      box.items.push(4)
      return box.items.length
    }, { items: [1] as number[] })
    expect(valueOf(mutated)).toBe(2)

    const bound = await runtime.run((_fx, n) => n + extra, 2, { bindings: { extra: 40 } })
    expect(valueOf(bound)).toBe(42)
    // Primitive and null inputs are values too.
    expect(valueOf(await runtime.run((_fx, s) => s.toUpperCase(), "abc"))).toBe("ABC")
    expect(valueOf(await runtime.run((_fx, v) => v === null, null))).toBe(true)
    expect(valueOf(await runtime.run((_fx, v) => typeof v))).toBe("undefined")
  })

  it("runs async arrows, function expressions, and async functions to their settled value", async () => {
    expect(valueOf(await runtime.run(async () => (await Promise.resolve(20)) + 1))).toBe(21)
    expect(
      valueOf(
        await runtime.run(function double(_fx: GuestContext, n: number) {
          return n * 2
        }, 21),
      ),
    ).toBe(42)
    expect(
      valueOf(
        await runtime.run(async function later(_fx, n: number) {
          const values = await Promise.all([n, Promise.resolve(n + 1)])
          return values
        }, 1),
      ),
    ).toEqual([1, 2])
  })

  it("hands a destructurable guest context whose built-ins are lazy getters", async () => {
    const result = await runtime.run(({ defineEffect, returns, Effect, Handlers }, city) => {
      const Weather = defineEffect("Weather", { tempC: (_city: string) => returns<number>() })
      const stub = Effect.intercept(Weather, { tempC: (c) => (c === "Denver" ? 18 : 22) })
      return Handlers.use(stub).run((c: string) => (Weather.tempC(c) * 9) / 5 + 32, city)
    }, "Denver")
    expect(valueOf(result)).toBe(64.4)

    const shape = await runtime.run((fx) =>
      Object.keys(fx).map((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(fx, key)
        return [key, typeof descriptor?.get, "value" in (descriptor ?? {})]
      }),
    )
    expect(valueOf(shape)).toEqual([
      ["defineEffect", "function", false],
      ["returns", "function", false],
      ["Effect", "function", false],
      ["Handlers", "function", false],
      ["Continuation", "function", false],
    ])
  })

  it("forks with a multi-shot collector, isolating each branch's objects", async () => {
    const result = await runtime.run(({ defineEffect, returns, Effect, Handlers }, coupons) => {
      const Branch = defineEffect("Branch", {
        choose: <T>(_options: T[]) => returns<T>(),
        prune: (_reason: string) => returns<never>(),
      })
      const exploreAll = Effect.collector(Branch, {
        choose: (options, k) => options.flatMap((option) => k.resume(option)),
        prune: (reason, k) => {
          k.abort(reason)
          return []
        },
      })
      const pruned = Effect.shared(0)
      const outcomes = Handlers.use(exploreAll).run(() => {
        const cart = { total: 100 }
        const coupon = Branch.choose(coupons)
        try {
          if (coupon === "SAVE20") cart.total -= 20
          if (coupon === "HALF_OFF") cart.total /= 2
          if (coupon === "EXPIRED") Branch.prune("expired coupon")
          return { coupon, total: cart.total }
        } finally {
          if (coupon === "EXPIRED") pruned.value += 1
        }
      })
      return { outcomes, pruned: pruned.value }
    }, ["SAVE20", "HALF_OFF", "EXPIRED"])
    expect(valueOf(result)).toEqual({
      outcomes: [
        { coupon: "SAVE20", total: 80 },
        { coupon: "HALF_OFF", total: 50 },
      ],
      pruned: 1,
    })
  })

  it("explores every Promise interleaving with Effect.explorePromises", async () => {
    const result = await runtime.run(({ Effect }) => {
      const runs = Effect.explorePromises(async () => {
        const account = { balance: 100 }
        const deposit = async (amount: number) => {
          await Promise.resolve()
          const current = account.balance
          await Promise.resolve()
          account.balance = current + amount
        }
        await Promise.all([deposit(10), deposit(25)])
        return account.balance
      })
      return { runs: runs.length, balances: [...new Set(runs.map((run) => run.value))].sort((a, b) => a - b) }
    })
    expect(valueOf(result)).toEqual({ runs: 20, balances: [110, 125, 135] })
  })

  it("reports whether Effect.explorePromisesReport finished within its branch budget", async () => {
    const result = await runtime.run(({ Effect }) => {
      const search = async () => {
        const account = { balance: 100 }
        async function deposit(amount: number) {
          await Promise.resolve()
          const current = account.balance
          await Promise.resolve()
          account.balance = current + amount
        }
        await Promise.all([deposit(10), deposit(25)])
        return account.balance
      }
      return [20, 19].map((maxBranches) => {
        const report = Effect.explorePromisesReport(search, { maxBranches })
        return [report.outcomes.length, report.truncated, report.exploredBranches, report.maxBranches]
      })
    })
    expect(valueOf(result)).toEqual([
      [20, false, 20, 20],
      [19, true, 19, 19],
    ])
  })

  it("round-trips a guest continuation through Continuation.fromBytes", async () => {
    const result = await runtime.run(({ defineEffect, returns, Effect, Handlers, Continuation }) => {
      const Ask = defineEffect("Ask", { number: () => returns<number>() })
      const saving = Effect.handler(Ask, { return: (v: number) => [v], number: (k) => Array.from(k.toBytes()) })
      const saved = Handlers.use(saving).run(() => Ask.number() + 1)
      const k = Continuation.fromBytes<number, number[]>(new Uint8Array(saved))
      return [k.resume(10), k.resume(41)]
    })
    expect(valueOf(result)).toEqual([[11], [42]])
  })

  it("pauses at a declared Host.effect, saves k.toBytes(), and resumes in another runtime", async () => {
    // Mirrors the README's "Pause to encrypted bytes, resume days later on another server" example.
    const continuationKey = crypto.getRandomValues(new Uint8Array(32))
    let savedBytes: Uint8Array | undefined
    const workerA = ForkScript.make({
      continuationKey,
      effects: () => ({
        "Approval.wait": Host.effect((request: { amount: number }, k) => {
          savedBytes = k.toBytes()
          return { status: "waiting", amount: request.amount }
        }),
      }),
    })
    const paused = await workerA.run(({ defineEffect, returns }, order) => {
      const Approval = defineEffect("Approval", {
        wait: (request: { amount: number }) => returns<boolean>(),
      })
      const approved = Approval.wait({ amount: order.amount })
      return approved ? `charged ${order.amount} ${order.currency}` : "cancelled"
    }, { amount: 250, currency: "USD" })
    // `paused` is typed from the guest function's return (a string), but the host effect answered first with its own
    // value, so the result holds that instead.
    expect(paused as unknown).toEqual({ ok: true, value: { status: "waiting", amount: 250 }, metadata: null })

    if (!savedBytes) throw new Error("Expected paused continuation")

    // Worker B has the same key but none of worker A's effects.
    const workerB = ForkScript.make({ continuationKey })
    const resumed = await workerB.resumeContinuation(savedBytes, true)
    expect(resumed).toEqual({ ok: true, value: "charged 250 USD", metadata: null })
    expect(valueOf(await workerB.resumeContinuation(savedBytes, false))).toBe("cancelled")
  })

  it("runs confined: a host variable the function closes over is a ReferenceError in the VM", async () => {
    // An object (not a `const` primitive, which Bun's transpiler may inline into the function's source as a literal).
    const secret = { token: "host-only" }
    const result = await runtime.run(() => secret.token)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.message).toContain("ReferenceError")
    expect(result.error.message).toContain("secret")

    const caught = await runtime.run(() => {
      try {
        return secret.token
      } catch (error) {
        return error instanceof ReferenceError
      }
    })
    expect(valueOf(caught)).toBe(true)
    // The host's globals stay out of reach too.
    expect(valueOf(await runtime.run(() => [typeof process, typeof Bun, typeof fetch]))).toEqual([
      "undefined",
      "undefined",
      "undefined",
    ])
  })

  it("runs a function's real source even when its toString is replaced", async () => {
    const fn = () => "real"
    fn.toString = () => "() => 'forged'"
    expect(valueOf(await runtime.run(fn))).toBe("real")
  })

  it("rejects functions with no source the VM can run on its own", async () => {
    const bound = ((_fx: GuestContext, n: number) => n).bind(null)
    await expect(runtime.run(bound, 1)).rejects.toThrow(/native or bound function/)
    await expect(runtime.run(Math.max as unknown as () => unknown)).rejects.toThrow(/'max'.*native or bound function/)
    const methods = {
      shorthand() {
        return 1
      },
      get getter() {
        return () => 1
      },
    }
    await expect(runtime.run(methods.shorthand)).rejects.toThrow(/'shorthand'.*isn't a standalone function expression/)
    const getter = Object.getOwnPropertyDescriptor(methods, "getter")!.get!
    await expect(runtime.run(getter)).rejects.toThrow(/isn't a standalone function expression/)
    await expect(runtime.run(class Thing {} as unknown as () => unknown)).rejects.toThrow(
      /isn't a standalone function expression/,
    )
    await expect(runtime.run("return 1" as unknown as () => unknown)).rejects.toThrow(/expects a function/)
  })

  it("strips TypeScript left in a function's source when the runtime strips guest TypeScript", async () => {
    // A host that keeps annotations in `toString` (rather than Bun's or Node's stripped source) gives source like this.
    const annotated = "(fx: unknown, n: number): number => n * 3"
    expect(valueOf(await runSource(runtime, annotated, 5))).toBe(15)
    expect(() => guestSourceProgram(annotated, "", 5, { typescript: false, prefix: privatePrefix() })).toThrow(
      /isn't a standalone function expression/,
    )
  })

  it("parses a function's source before calling it native, so a trailing '{ [native code] }' comment still runs", async () => {
    expect(valueOf(await runSource(runtime, "(fx, n) => n + 1 // { [native code] }", 41))).toBe(42)
    expect(valueOf(await runSource(runtime, "function f() { return 7 } /* { [native code] } */"))).toBe(7)
    // A real native function's source doesn't parse, and gets the clearer message.
    expect(() =>
      guestSourceProgram("function max() { [native code] }", "max", undefined, { typescript: true, prefix: privatePrefix() }),
    ).toThrow(/'max'.*native or bound function/)
  })

  it("passes no input as `void 0` and input in a private binding no binding or host global can shadow", async () => {
    const shadowed = await runtime.run(
      (_fx, input) => [input === void 0, typeof input, __forkscript_run_input__],
      undefined,
      { bindings: { undefined: 7, __forkscript_run_input__: "x" } },
    )
    expect(valueOf(shadowed)).toEqual([true, "undefined", "x"])
    const withInput = await runtime.run((_fx, input) => [input, __forkscript_run_input__], { n: 1 }, {
      bindings: { undefined: 7, __forkscript_run_input__: "x" },
    })
    expect(valueOf(withInput)).toEqual([{ n: 1 }, "x"])

    // Host globals win over bindings, yet still not over the input.
    const hosted = ForkScript.make({ globals: () => ({ __forkscript_run_input__: Host.fn(() => "host") }) })
    const fromHost = await hosted.run(async (_fx, input) => [input, await (__forkscript_run_input__ as () => Promise<string>)()], [1, 2], {
      bindings: { __forkscript_run_input__: "x" },
    })
    expect(valueOf(fromHost)).toEqual([[1, 2], "host"])
    expect(valueOf(await hosted.run((_fx, input) => input === void 0))).toBe(true)
  })

  it("hands the VM's own built-ins in the guest context even when a binding or host global shadows them", async () => {
    const weather = ({ defineEffect, returns, Effect, Handlers }: GuestContext, city: string) => {
      const Weather = defineEffect("Weather", { tempC: (_city: string) => returns<number>() })
      const stub = Effect.intercept(Weather, { tempC: (c) => (c === "Denver" ? 18 : 22) })
      return Handlers.use(stub).run((c: string) => Weather.tempC(c), city)
    }
    const bindings = { Effect: null, Handlers: null, defineEffect: null, returns: null, Continuation: null }
    expect(valueOf(await runtime.run(weather, "Denver", { bindings }))).toBe(18)
    // The guest's own global names keep the caller's binding.
    expect(valueOf(await runtime.run((fx) => [Effect, typeof fx.Effect.intercept], undefined, { bindings }))).toEqual([
      null,
      "function",
    ])

    const hosted = ForkScript.make({
      globals: () => ({ Effect: Host.fn(() => "host Effect"), Handlers: Host.fn(() => "host Handlers") }),
    })
    expect(valueOf(await hosted.run(weather, "Oslo"))).toBe(22)
    expect(valueOf(await hosted.run(async () => await (Effect as () => Promise<string>)()))).toBe("host Effect")
  })

  it("copies input only when it is JSON, naming where a value that isn't is", async () => {
    const echo = (_fx: GuestContext, input: unknown) => input
    const rejects = (input: unknown, message: RegExp) =>
      expect(runtime.run(echo as (fx: GuestContext, input: Json) => unknown, input as Json)).rejects.toThrow(message)
    await rejects(new Date(0), /input is a Date, which isn't JSON/)
    await rejects({ a: [1, { when: new Date(0) }] }, /input\.a\[1\]\.when is a Date/)
    await rejects({ pattern: /x/ }, /input\.pattern is a RegExp/)
    await rejects({ "odd key": new Map() }, /input\["odd key"\] is a Map/)
    await rejects([new Set([1])], /input\[0\] is a Set/)
    await rejects({ f: () => 1 }, /input\.f is a function/)
    await rejects({ s: Symbol("s") }, /input\.s is a symbol/)
    await rejects({ big: 10n }, /input\.big is a BigInt/)
    await rejects({ nested: { missing: undefined } }, /input\.nested\.missing is undefined/)
    await rejects([1, , 3], /input\[1\] is an array hole/)
    class Point {
      constructor(readonly x: number) {}
    }
    await rejects({ at: new Point(1) }, /input\.at is an instance of Point/)
    await rejects(
      Object.defineProperty({}, "live", { get: () => 1, enumerable: true }),
      /input\.live is an accessor property/,
    )
    const cyclic: Record<string, unknown> = { list: [] }
    ;(cyclic.list as Array<unknown>).push(cyclic)
    await rejects(cyclic, /input\.list\[0\] refers back to an object that contains it/)

    // A value reached twice without a cycle is fine, and so are objects without a prototype and a `__proto__` key.
    const shared = { n: 1 }
    expect(valueOf(await runtime.run((_fx, input) => input.a.n + input.b.n, { a: shared, b: shared }))).toBe(2)
    const bare = Object.assign(Object.create(null) as Record<string, number>, { n: 5 })
    expect(valueOf(await runtime.run((_fx, input) => input.n, bare))).toBe(5)
    expect(valueOf(await runtime.run((_fx, input) => Object.keys(input), JSON.parse('{"__proto__": 1, "a": 2}')))).toEqual(
      ["__proto__", "a"],
    )
  })

  it("stops on its signal like execute", async () => {
    const controller = new AbortController()
    const pending = Runtime.make().run(() => {
      for (;;) {}
    }, undefined, { signal: controller.signal })
    setTimeout(() => controller.abort("stop"), 20)
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })
})

describe("forkscript/effect runtime.run", () => {
  class Prices extends Context.Service<Prices, { readonly of: (sku: string) => number }>()("Prices") {}

  it("runs a function with the caller's services reaching host functions", async () => {
    const runtime = EffectForkScript.make({
      globals: () => ({
        price: EffectHost.fn(([sku]: ReadonlyArray<string>) => Fx.map(Prices, (prices) => prices.of(sku))),
      }),
    })
    const program = runtime.run(
      async ({ defineEffect, returns, Effect, Handlers }, skus) => {
        const Discount = defineEffect("Discount", { rate: () => returns<number>() })
        const tenPercent = Effect.intercept(Discount, { rate: () => 0.9 })
        const totals: number[] = []
        for (const sku of skus) totals.push(await price(sku))
        return Handlers.use(tenPercent).run(() => totals.reduce((a, b) => a + b, 0) * Discount.rate())
      },
      ["apple", "pear"],
    )
    const result = await Fx.runPromise(
      Fx.provideService(program, Prices, { of: (sku) => (sku === "apple" ? 10 : 20) }),
    )
    expect(valueOf(result)).toBe(27)
  })

  it("makes running a function with no evaluable source a defect", async () => {
    const exit = await Fx.runPromiseExit(EffectForkScript.make().run(Math.min as unknown as () => unknown))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toMatch(/native or bound function/)
  })

  it("makes input that isn't JSON a defect, and keeps the guest context and input private", async () => {
    const runtime = EffectForkScript.make()
    const exit = await Fx.runPromiseExit(runtime.run((_fx, input) => input, { when: new Date(0) } as unknown as Json))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toMatch(/input\.when is a Date/)
    const shadowed = await Fx.runPromise(
      runtime.run(({ Effect }, input) => [input, typeof Effect.intercept], 3, {
        bindings: { Effect: null, undefined: 7, __forkscript_run_input__: "x" },
      }),
    )
    expect(valueOf(shadowed)).toEqual([3, "function"])
  })
})

// Host-only names the confined tests mention; declared so the host file typechecks.
declare const extra: number
declare const price: (sku: string) => Promise<number>
declare const __forkscript_run_input__: unknown
declare const Effect: unknown

describe("runtime.run types", () => {
  it("infers input from the argument and checks the function against it (checked by tsc --noEmit)", () => {
    const _typecheckOnly = () => {
      void runtime.run((_fx, input) => input.n.toFixed(1), { n: 1 })
      void runtime.run(({ Effect }) => Effect.wildcard)
      void runtime.run(async () => 1)
      // @ts-expect-error input must be JSON, which a function isn't
      void runtime.run((_fx, input) => input, () => 1)
      // @ts-expect-error the input doesn't match the function's parameter
      void runtime.run((_fx, input: number) => input, "x")
      // @ts-expect-error the guest context holds only the guest built-ins
      void runtime.run((fx) => fx.process)
      // @ts-expect-error the input is missing the field the function reads
      void runtime.run((_fx, input: { n: number }) => input.n, { m: 1 })
      // @ts-expect-error a function that takes an input needs one
      void runtime.run<number>((_, n) => n.toFixed())
      // @ts-expect-error so does one whose input parameter is annotated
      void runtime.run((_fx, n: number) => n.toFixed())
      void runtime.run((_fx, input) => input === undefined, undefined)

      const effectRuntime = EffectForkScript.make()
      // @ts-expect-error the Effect runtime's run needs the input too
      void effectRuntime.run<number>((_, n) => n.toFixed())
      void effectRuntime.run((_, n) => n.toFixed(), 1)
    }
    expect(typeof _typecheckOnly).toBe("function")
  })

  it("finds a host function's services as deep as the cap, and needs GlobalsNestedTooDeep past it", () => {
    class Prices extends Context.Service<Prices, { readonly of: (sku: string) => number }>()("Prices") {}
    const price = EffectHost.fn(([sku]: ReadonlyArray<string>) => Fx.map(Prices, (prices) => prices.of(sku)))
    const _typecheckOnly = () => {
      // The host function sits under eight objects: the deepest `Services` looks.
      const atCap = EffectForkScript.make({ globals: () => ({ a: { b: { c: { d: { e: { f: { g: { h: price } } } } } } } }) })
      // @ts-expect-error the runtime needs Prices
      void Fx.runPromise(atCap.execute("1"))
      void Fx.runPromise(Fx.provideService(atCap.execute("1"), Prices, { of: () => 1 }))

      // One more level, and the runtime needs what no layer provides, rather than nothing.
      const pastCap = EffectForkScript.make({
        globals: () => ({ a: { b: { c: { d: { e: { f: { g: { h: { i: price } } } } } } } } }),
      })
      // @ts-expect-error the runtime needs GlobalsNestedTooDeep, which nothing provides
      void Fx.runPromise(Fx.provideService(pastCap.execute("1"), Prices, { of: () => 1 }))
    }
    expect(typeof _typecheckOnly).toBe("function")
  })
})

describe("TypeScript guest files", () => {
  it("keeps a program's final expression as its result once types are stripped", async () => {
    const source = `/// <reference types="forkscript/globals" />
declare const n: number
const totals: number[] = [n, n + 1]
totals
`
    expect(valueOf(await runtime.execute(source, { bindings: { n: 1 } }))).toEqual([1, 2])
    expect(valueOf(await Runtime.make().execute("const t = [1]\nt\n"))).toEqual([1])
  })

  it("finds only real top-level import type and declare statements, across lines", () => {
    const blanked = (code: string) => topLevelTypeDeclarations(code).map(([start, end]) => code.slice(start, end))
    expect(blanked('import type {} from "forkscript/globals"\nreturn 1')).toEqual(['import type {} from "forkscript/globals"'])
    expect(blanked('import type {\n  A,\n  B,\n} from "./types"; const x = 1')).toEqual([
      'import type {\n  A,\n  B,\n} from "./types";',
    ])
    expect(blanked('import type * as T from "t"\nimport type D from "d"')).toEqual(['import type * as T from "t"', 'import type D from "d"'])
    // A value import named `type`, and a type import that isn't erased, stay.
    expect(blanked('import type from "m"\nimport type X = require("m")')).toEqual([])
    // Text that looks like one inside a template, a string, a comment, or a nested block stays too.
    expect(blanked('const t = `\nimport type {} from "x"\ndeclare const y: number\n`')).toEqual([])
    expect(blanked('const t = `${`\nimport type {} from "x"`}`; const s = "import type {} from \'x\'"')).toEqual([])
    expect(blanked('// import type {} from "x"\n/* declare const y: number */')).toEqual([])
    expect(blanked('function f() {\n  declare const y: number\n}')).toEqual([])
    expect(
      blanked(
        'declare const a: string\ndeclare const b: {\n  n: number\n}\ndeclare function f(\n  x: number,\n): void\ndeclare const c:\n  | "x"\n  | "y"\nconst after = 1',
      ),
    ).toEqual([
      "declare const a: string",
      "declare const b: {\n  n: number\n}",
      "declare function f(\n  x: number,\n): void",
      'declare const c:\n  | "x"\n  | "y"',
    ])
    expect(blanked('declare global\n{\n  const g: number\n}\ndeclare const m: Map<\n  string,\n  number\n>; m')).toEqual([
      "declare global\n{\n  const g: number\n}",
      "declare const m: Map<\n  string,\n  number\n>;",
    ])
    // Braces holding only `type` specifiers import only types; any value specifier (or a default) imports a value.
    expect(blanked('import { type A, type B as C } from "a"\nimport { type } from "b"\nimport { type as t } from "c"')).toEqual([
      'import { type A, type B as C } from "a"',
    ])
    expect(blanked('import { type A, b } from "a"\nimport D, { type E } from "d"\nimport {} from "e"')).toEqual([])
    const values = (code: string) => topLevelValueImports(code).map(([start, end]) => code.slice(start, end))
    expect(values('import { type A, b } from "a";\nimport "side"\nimport * as ns from "n" with { type: "json" }\nimport("dyn")')).toEqual([
      'import { type A, b } from "a";',
      'import "side"',
      'import * as ns from "n" with { type: "json" }',
    ])
    // `declare` as a name, or alone on its line, isn't a declaration.
    expect(blanked("const declare = 1\ndeclare\nconst z = 2")).toEqual([])
    // A default value import named `type` beside braces or before `from` is a value import; `import type from from` isn't.
    expect(blanked('import type, { URL } from "url"\nimport type, * as ns from "n"\nimport type from from "f"')).toEqual([
      'import type from from "f"',
    ])
    expect(values('import type, { URL } from "url"\nimport type, * as ns from "n"')).toEqual([
      'import type, { URL } from "url"',
      'import type, * as ns from "n"',
    ])
    // A regular expression right after a control-flow condition's `)` is one, not a division: its `{` opens nothing.
    expect(blanked('if (ok) /[{]/.test(text);\ndeclare const a: string')).toEqual(["declare const a: string"])
    expect(blanked('while (x) /[(]/.exec(s)\nfor (;;) /[[]/u.test(s)\nfor await (const y of z) /{/.test(y)\ndeclare const b: 1')).toEqual([
      "declare const b: 1",
    ])
    // After any other `)` a `/` divides.
    expect(blanked('const q = (a) / 2 / (b)\ndeclare const c: 1')).toEqual(["declare const c: 1"])
    expect(blanked('x.if (a) / 2; declare const d: 1')).toEqual(["declare const d: 1"])
    // Blanking keeps every line break, so the rest of the program keeps its lines and columns.
    const code = 'import type {\n  A,\n} from "a"\nreturn 1'
    const out = blankTopLevelTypeDeclarations(code)
    expect(out.length).toBe(code.length)
    expect(out.split("\n").length).toBe(code.split("\n").length)
    expect(out.endsWith("\nreturn 1")).toBe(true)
  })

  it("keeps a template literal that merely looks like an import type, above a top-level return", async () => {
    const source = `import type {
  Cap,
} from "forkscript/globals"
declare const n: number
declare const shape: {
  readonly label: string
}
const text = \`
import type {} from "x"
declare const y: number
\`
return [text, n + 1, shape.label]
`
    expect(valueOf(await runtime.execute(source, { bindings: { n: 1, shape: { label: "ok" } } }))).toEqual([
      '\nimport type {} from "x"\ndeclare const y: number\n',
      2,
      "ok",
    ])
  })

  it("strips the same way under Node", async () => {
    const node = Bun.which("node")
    if (node === null) {
      console.warn("node not found: skipping the Node stripping check")
      return
    }
    const sources = [
      'import type {\n  Cap,\n} from "forkscript/globals"\ndeclare const shape: {\n  readonly n: number\n}\nconst text = `\nimport type {} from "x"\n`\nreturn [text, shape.n]\n',
      'import type {} from "forkscript/globals"\nconst t: number[] = [1]\nt\n',
      // Value imports, and a braced type-only one, above a top-level return: a function can't hold an import.
      'import { type Cap } from "forkscript"\nimport { URL as U, type URLSearchParams } from "url"\nconst host: string = new U("http://a.b/").host\nreturn host\n',
      // A default value import named `type`, which must survive the wrapping.
      'import type, { URL } from "url"\nconst host: string = new URL("http://a.b/").host\nreturn [typeof type.URLSearchParams, host]\n',
      // A regular expression after a condition, whose `{` mustn't hide the declare after it.
      'declare const text: string\nlet hits = 0\nif (text.length > 0) /[{]/.test(text) && hits++\ndeclare const more: number\nreturn [hits, more]\n',
    ]
    const script = `const { stripTypeScript } = await import(process.argv[2])
const sources = JSON.parse(process.argv[3])
console.log(JSON.stringify(sources.map((source) => stripTypeScript(source))))
`
    const dir = await mkdtemp(path.join(tmpdir(), "forkscript-strip-"))
    const file = path.join(dir, "strip.mjs")
    await Bun.write(file, script)
    const child = Bun.spawnSync([node, file, new URL("../src/typescript.ts", import.meta.url).pathname, JSON.stringify(sources)])
    await rm(dir, { recursive: true, force: true })
    if (child.exitCode !== 0) throw new Error(`node failed: ${child.stderr.toString()}`)
    const stripped = JSON.parse(child.stdout.toString()) as Array<string>
    // Node's stripping keeps every line where it was.
    expect(stripped.map((code) => code.split("\n").length)).toEqual(sources.map((code) => code.split("\n").length))
    const plain = Runtime.make()
    expect(valueOf(await plain.execute(stripped[0]!, { bindings: { shape: { n: 3 } } }))).toEqual(['\nimport type {} from "x"\n', 3])
    expect(valueOf(await plain.execute(stripped[1]!))).toEqual([1])
    expect(valueOf(await plain.execute(stripped[2]!))).toBe("a.b")
    expect(stripped[2]!.startsWith(" ".repeat('import { type Cap } from "forkscript"'.length) + "\nimport {")).toBe(true)
    expect(valueOf(await plain.execute(stripped[3]!))).toEqual(["function", "a.b"])
    expect(valueOf(await plain.execute(stripped[4]!, { bindings: { text: "a{b", more: 7 } }))).toEqual([1, 7])
  })

  it("keeps a default import named type and a regex after a condition under Bun's stripping too", async () => {
    const named = 'import type, { URL } from "url"\nconst host: string = new URL("http://a.b/").host\nreturn [typeof type.URLSearchParams, host]\n'
    expect(valueOf(await runtime.execute(named))).toEqual(["function", "a.b"])
    const regex = 'declare const text: string\nlet hits = 0\nif (text.length > 0) /[{]/.test(text) && hits++\ndeclare const more: number\nreturn [hits, more]\n'
    expect(valueOf(await runtime.execute(regex, { bindings: { text: "a{b", more: 7 } }))).toEqual([1, 7])
  })

  it("strips a type-only import above a top-level return", async () => {
    const source = `import type {} from "forkscript/globals"
const Weather = defineEffect("Weather", { tempC: (city: string) => returns<number>() })
const stub = Effect.intercept(Weather, { tempC: () => 20 })
return Handlers.use(stub).run(() => Weather.tempC("Oslo"))
`
    expect(valueOf(await runtime.execute(source))).toBe(20)
  })
})
