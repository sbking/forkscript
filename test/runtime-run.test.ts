import { describe, expect, it } from "bun:test"
import { Cause, Context, Effect as Fx, Exit } from "effect"
import { ForkScript as EffectForkScript, Host as EffectHost } from "../src/effect/index.js"
import { ForkScript, Host, Runtime, type GuestContext } from "../src/index.js"
import { guestSourceProgram } from "../src/runtime/guest-function.js"

// `runtime.run(fn, input, options)`: guest code written as an ordinary function in a host file, typechecked and
// highlighted as TypeScript, whose source runs confined in the VM.

const runtime = ForkScript.make()

const valueOf = (result: Runtime.Result) => {
  if (!result.ok) throw new Error(`Program failed (${result.error.kind}): ${result.error.message}`)
  return result.value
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

  it("pauses at a Host.effect, saves k.toBytes(), and resumes in another runtime", async () => {
    const continuationKey = crypto.getRandomValues(new Uint8Array(32))
    let saved: Uint8Array | undefined
    const workerA = ForkScript.make({
      continuationKey,
      effects: () => ({
        WaitForApproval: Host.effect((_draft, k) => {
          saved = k.toBytes()
          return { status: "waiting" }
        }),
      }),
    })
    const paused = await workerA.run(({ Effect }, draft) => {
      const approved = Effect.perform<boolean>("WaitForApproval", draft)
      return approved ? `charged ${draft.amount}` : "cancelled"
    }, { amount: 250, currency: "USD" })
    expect(valueOf(paused)).toEqual({ status: "waiting" })
    expect(saved).toBeInstanceOf(Uint8Array)

    const workerB = ForkScript.make({ continuationKey, effects: () => ({ WaitForApproval: Host.fn(() => true) }) })
    expect(valueOf(await workerB.resumeContinuation(saved!, true))).toBe("charged 250")
    expect(valueOf(await workerB.resumeContinuation(saved!, false))).toBe("cancelled")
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
    const typed = guestSourceProgram(annotated, "", 5, { typescript: true })
    expect(valueOf(await runtime.execute(typed.code, { bindings: typed.bindings }))).toBe(15)
    expect(() => guestSourceProgram(annotated, "", 5, { typescript: false })).toThrow(
      /isn't a standalone function expression/,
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
})

// Host-only names the confined tests mention; declared so the host file typechecks.
declare const extra: number
declare const price: (sku: string) => Promise<number>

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

  it("strips a type-only import above a top-level return", async () => {
    const source = `import type {} from "forkscript/globals"
const Weather = defineEffect("Weather", { tempC: (city: string) => returns<number>() })
const stub = Effect.intercept(Weather, { tempC: () => 20 })
return Handlers.use(stub).run(() => Weather.tempC("Oslo"))
`
    expect(valueOf(await runtime.execute(source))).toBe(20)
  })
})
