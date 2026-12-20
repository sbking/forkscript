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
