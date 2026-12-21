import { expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { Runtime } from "../src/index.js"

it("clones a closure reached from its own parked finally frame and agrees with Node on stale cleanup", async () => {
  const source = readFileSync(new URL("fixtures/nfr.js", import.meta.url), "utf8")
  const cases = [["NFR", false], ["NFR", true], ["RNF", false], ["RNF", true]]
  const native = JSON.parse(execFileSync("node", ["--input-type=module", "--eval", `${source}
    console.log(JSON.stringify(await Promise.all(${JSON.stringify(cases)}.map(args => exercise(...args)))))
  `], { encoding: "utf8" }))
  expect(native).toEqual([[2, "new"], [2, "new"], [3, "new"], [2, "new"]])
  for (const order of ["fifo", "adversarial"]) {
    const result = await Runtime.make().execute(`${source}
      return ${JSON.stringify(cases)}.map(args =>
        Fx.explorePromisesReport(() => exercise(...args), { order: "${order}" }).outcomes.map(o => o.value))
    `)
    expect(result).toMatchObject({
      ok: true,
      value: native.map((value: unknown, i: number) => Array(order === "fifo" ? 1 : i < 2 ? 5 : 3).fill(value)),
    })
  }
})

it("agrees with Node on the FIFO winner and exposes the impossible winner only in stress mode", async () => {
  const race = "async () => await Promise.race([Promise.resolve(1), Promise.resolve(2)])"
  const native = Number(execFileSync("node", ["--input-type=module", "--eval", `console.log(await (${race})())`]))
  expect(native).toBe(1)
  const result = await Runtime.make().execute(`
    const race = ${race}
    const fifo = Fx.explorePromisesReport(race)
    const stress = Fx.explorePromises(race, { order: "adversarial" })
    return [fifo.outcomes, stress.find(r => r.value === 2)]
  `)
  expect(result).toMatchObject({ ok: true, value: [[{ value: native, schedule: [] }], { value: 2, schedule: [1, 0] }] })
})

it("replays one leaf, isolates nested random cursors and drains microtasks before arrivals", async () => {
  const source = readFileSync(new URL("fixtures/replay-promises.js", import.meta.url), "utf8")
  expect(await Runtime.make({ deterministic: true }).execute(source)).toMatchObject({
    ok: true,
    value: [[true, true], [["A,drain,B,drain", [0], ["A", "B"]], ["B,drain,A,drain", [1], ["B", "A"]]], true],
  })
})

it("retires unreachable multi-shot work without exempting live pending promises", async () => {
  const result = await Runtime.make().execute(`
    let count = 0
    for (let i = 0; i < 6; i++) {
      const r = Fx.explorePromisesReport(async () => {
        async function task() { await null }
        await Promise.all([task(), task(), task(), task()])
        return true
      }, { order: "adversarial", maxBranches: 500 })
      count += r.exploredBranches
    }
    const live = []
    try { for (let i = 0; i <= 10000; i++) live.push(new Promise(() => {})) }
    catch (e) { return [count, live.length, e.name] }
    return false
  `)
  expect(result).toMatchObject({ ok: true, value: [3000, 10000, "RangeError"] })
}, 30000)

it("reports rejected schedules and still throws for direct exploration", async () => {
  const source = readFileSync(new URL("fixtures/rejected-schedules.js", import.meta.url), "utf8")
  const outcomes = [[[0], "offline"], [[1], 1]]
  expect(await Runtime.make().execute(source)).toMatchObject({
    ok: true,
    value: [outcomes, outcomes, "direct", "direct"],
  })
})

it("charges pending promises copied into competing schedules before returning a report", async () => {
  const result = await Runtime.make().execute(`
    try {
      const report = Fx.explorePromisesReport(async () => {
        const pending = Array.from({ length: 5100 }, () => new Promise(() => {}))
        Fx.enqueueTask("first", () => {})
        Fx.enqueueTask("second", () => {})
        return pending
      })
      return report.outcomes.length
    } catch (e) { return [e.name, e.message] }
  `)
  expect(result).toMatchObject({ ok: true, value: ["RangeError", expect.stringContaining("Too many pending promises")] })
})

it("recounts after discarding a large report and admits exactly 10,000 live promises", async () => {
  const result = await Runtime.make().execute(`
    function discard() {
      Fx.explorePromisesReport(async () => {
        const pending = Array.from({ length: 3400 }, () => new Promise(() => {}))
        Fx.enqueueTask("first", () => pending.length)
        Fx.enqueueTask("second", () => pending.length)
        return pending
      })
    }
    discard()
    const live = []
    try { for (let i = 0; i <= 10000; i++) live.push(new Promise(() => {})) }
    catch (e) { return [live.length, e.name] }
    return false
  `)
  expect(result).toMatchObject({ ok: true, value: [10000, "RangeError"] })
})

it("copies a materialized stack when an outer branch captures a rejection", async () => {
  const result = await Runtime.make().execute(`
    const Fork = Fx.op("fork")
    return Fx.handle(() => {
      const item = Fx.explorePromisesReport(async () => { throw Error("offline") }).outcomes[0]
      const stack = item.value.stack
      Fx.perform(Fork)
      return item.value.stack === stack && item.value.message === "offline"
    }, { [Fork](_, k) { return [k.resume(), k.resume()] } })
  `)
  expect(result).toMatchObject({ ok: true, value: [true, true] })
})

it("keeps rejected objects, aliases and error properties local to each schedule", async () => {
  const result = await Runtime.make().execute(`
    function sample(make) {
      const report = Fx.explorePromisesReport(async () => {
        const reason = make()
        const data = { x: 0 }
        reason.left = data
        reason.right = data
        Fx.enqueueTask("one", () => data.x = 1)
        Fx.enqueueTask("two", () => reason.right.x = 2)
        throw reason
      })
      const [first, second] = report.outcomes
      const a = first.value, b = second.value
      const summary = [first.rejected, second.rejected, a !== b, a.left !== b.left,
        a.left === a.right, b.left === b.right,
        a.left.x, b.left.x, a instanceof Error, b instanceof Error]
      a.left.x = 3
      return [...summary, b.right.x]
    }
    return [sample(() => ({})), sample(() => Error("custom"))]
  `)
  const expected = [true, true, true, true, true, true, 2, 1]
  expect(result).toMatchObject({ ok: true, value: [[...expected, false, false, 1], [...expected, true, true, 1]] })
  if (!result.ok) return
  expect(result.warnings).toBeUndefined()
})

it("materializes a built-in rejection once per shot, shared with that shot's observers", async () => {
  const result = await Runtime.make().execute(`
    const report = Fx.explorePromisesReport(() => {
      const bad = (async () => null.missing)()
      bad.catch(e => {
        e.data = { x: 0 }
        Fx.enqueueTask("one", () => e.data.x = 1)
        Fx.enqueueTask("two", () => e.data.x = 2)
      })
      return bad
    })
    const [a, b] = report.outcomes.map(o => o.value)
    return [a !== b, a instanceof TypeError, b instanceof TypeError, a.data.x, b.data.x]
  `)
  expect(result).toMatchObject({ ok: true, value: [true, true, true, 2, 1] })
  if (!result.ok) return
  expect(result.warnings).toBeUndefined()
})

for (const [size, tasks, nested] of [[3400, 2, false], [5000, 2, false], [3400, 1, true], [3400, 2, true]] as const) {
  it(`releases ${size} pending promises in discarded rejections (${tasks} tasks, nested=${nested})`, async () => {
    const result = await Runtime.make().execute(`
      function discard() {
        Fx.explorePromisesReport(async () => {
          const pending = Array.from({ length: ${size} }, () => new Promise(() => {}))
          for (let i = 0; i < ${tasks}; i++) Fx.enqueueTask("task", () => {})
          throw pending
        })
      }
      ${nested ? "Fx.explorePromisesReport(async () => discard())" : "discard()"}
      const live = []
      try { while (live.length < 10001) live.push(new Promise(() => {})) }
      catch (e) { return [live.length, e.name] }
    `)
    expect(result).toMatchObject({ ok: true, value: [10000, "RangeError"] })
    if (!result.ok) return
    expect(result.warnings).toBeUndefined()
  })
}

it("observes only the returned promise, including when it rejects after a fork", async () => {
  const result = await Runtime.make().execute(`
    Promise.reject(Error("outside"))
    const report = Fx.explorePromisesReport(() => new Promise((_, reject) => {
      Fx.enqueueTask("one", () => reject("one"))
      Fx.enqueueTask("two", () => reject("two"))
    }))
    return report.outcomes.map(o => o.value)
  `)
  expect(result).toMatchObject({ ok: true, value: ["one", "two"] })
  if (!result.ok) return
  expect(result.warnings).toHaveLength(1)
  expect(result.warnings?.[0].message).toContain("Unhandled rejection from an un-awaited promise: Error: outside")
})

it("forks all four combinators before the first item, after it and in return cleanup", async () => {
  const source = readFileSync(new URL("fixtures/combinator-forks.js", import.meta.url), "utf8")
  const fulfilled = (value: number) => ({ status: "fulfilled", value })
  const all = [[[1, 3], 3], [[1, 5], 5]]
  const single = [[1, 3], [1, 5]]
  const settled = [[[fulfilled(1), fulfilled(3)], 3], [[fulfilled(1), fulfilled(5)], 5]]
  expect(await Runtime.make().execute(source)).toMatchObject({
    ok: true,
    value: [
      [[[3], [5]], all, all],
      [[3, 5], single, single],
      [[3, 5], single, single],
      [[[fulfilled(3)], [fulfilled(5)]], settled, settled],
    ],
  })
})

it("clones the constructor field initializer with its captured cells", async () => {
  const result = await Runtime.make().execute(`
    const Fork = Fx.op("fork")
    return Fx.handle(() => {
      let count = 0
      class Item { value = ++count }
      Fx.perform(Fork)
      return [new Item().value, count]
    }, { [Fork](_, k) { return [k.resume(), k.resume()] } })
  `)
  expect(result).toMatchObject({ ok: true, value: [[1, 1], [1, 1]] })
})

const adoption = `Fx.explorePromisesReport(async () => {
  Promise.resolve().then(() => 0)
  return Promise.reject(Array.from({ length: 2000 }, () => new Promise(() => {})))
}, { order: "adversarial" })`
const deferred = `Fx.explorePromisesReport(async () => {
  const rejected = Promise.reject(Array.from({ length: 3400 }, () => new Promise(() => {})))
  await new Promise(resolve => {
    Fx.enqueueTask("first", resolve)
    Fx.enqueueTask("second", resolve)
  })
  return await rejected
})`

for (const [name, code] of [
  ["adopted", adoption],
  ["nested adopted", `Fx.explorePromisesReport(async () => { ${adoption} })`],
  ["awaited after competing arrivals", deferred],
] as const) {
  it(`releases discarded ${name} rejections without warnings`, async () => {
    const result = await Runtime.make().execute(`
      function discard() { ${code} }
      discard()
      const live = []
      try { while (live.length <= 10000) live.push(new Promise(() => {})) }
      catch (e) { return [live.length, e.name] }
    `)
    expect(result).toMatchObject({ ok: true, value: [10000, "RangeError"] })
    if (result.ok) expect(result.warnings).toBeUndefined()
  })
}

it("still charges both retained rejection payloads against the live limit", async () => {
  const result = await Runtime.make().execute(`
    const report = ${deferred}
    const live = []
    try { while (live.length <= 10000) live.push(new Promise(() => {})) }
    catch (e) { return [report.outcomes.map(o => o.value.length), live.length, e.name] }
  `)
  expect(result).toMatchObject({ ok: true, value: [[3400, 3400], 3200, "RangeError"] })
  if (result.ok) expect(result.warnings).toBeUndefined()
})

it("keeps genuine outer and inner warnings and forgets late-handled rejections", async () => {
  const result = await Runtime.make().execute(`
    Promise.reject(Error("outside"))
    Fx.explorePromisesReport(async () => {
      Promise.reject(Error("inside"))
      Fx.runDelimited(() => Promise.reject("caught").catch(() => 0))
    })
    const item = Fx.runDelimited(() => ({ bad: Promise.reject("caught after return") }))
    item.bad.catch(() => 0)
    return 1
  `)
  expect(result).toMatchObject({ ok: true, value: 1 })
  if (result.ok) expect(result.warnings?.map(w => w.message)).toEqual([
    expect.stringContaining("Error: outside"), expect.stringContaining("Error: inside"),
  ])
})

it("warns once until every published sibling has a rejection handler", async () => {
  const source = readFileSync(new URL("fixtures/sibling-rejections.js", import.meta.url), "utf8")
  for (const [handlers, count] of [1, 1, 1, 0].entries()) {
    const result = await Runtime.make().execute(`const handlers = ${handlers}\n${source}`)
    expect(result).toMatchObject({ ok: true, value: [2, true] })
    if (result.ok) {
      expect(result.warnings ?? []).toHaveLength(count)
      if (count) expect(result.warnings?.[0].message).toContain("shared")
    }
  }
})
