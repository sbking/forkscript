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
