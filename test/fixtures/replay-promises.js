const initial = Fx.randomState()
const first = Math.random()
const second = Math.random()
const third = Math.random()
const fourth = Math.random()
Fx.restoreRandomState(initial)
const finished = Fx.shared(0)
const race = async () => {
  const winner = await Promise.race([Promise.resolve(1), Promise.resolve(2)])
  const draw = Math.random()
  if (winner === 2) Math.random()
  finished.value++
  return [winner, draw]
}
const order = "adversarial"
const all = Fx.explorePromisesReport(race, { order, trace: true }).outcomes
if (all.length !== 4 || Fx.randomState() !== initial) throw Error("exploration changed its parent")
for (const i of [0, 2, 3]) {
  const item = all[i]
  if (item.value[1] !== first) throw Error("sibling consumed a draw")
  const before = finished.value
  const report = Fx.explorePromisesReport(race, { order, trace: true, replay: item.schedule })
  if (finished.value !== before + 1 || report.truncated || report.exploredBranches !== 1 ||
      JSON.stringify(report.outcomes) !== JSON.stringify([item])) throw Error("replay " + i)
  Fx.restoreRandomState(item.randomState)
  if (Math.random() !== (item.value[0] === 2 ? third : second)) throw Error("wrong ending cursor")
  Fx.restoreRandomState(initial)
}
for (const replay of [[], [0], [0, 0, 0], [2, 0], [-1, 0], [0, 1.5], [NaN, 1], ["0", 1], {}]) {
  let rejected = false
  try { Fx.explorePromisesReport(race, { order, replay, trace: true }) }
  catch (e) { rejected = e.name === "RangeError" }
  if (!rejected) throw Error("accepted invalid replay " + JSON.stringify(replay))
}
const outer = Fx.explorePromisesReport(async () => {
  const x = Math.random()
  const inner = Fx.explorePromisesReport(race, { order, trace: false })
  if (inner.outcomes.some(o => o.steps !== undefined || o.value[1] !== second)) throw Error("nested branch")
  Fx.restoreRandomState(inner.outcomes[3].randomState)
  return [x === first, Math.random() === fourth]
})
const arrivals = Fx.explorePromisesReport(async () => {
  const seen = []
  const request = label => new Promise(resolve => Fx.enqueueTask(label, () => {
    seen.push(label)
    resolve()
  })).then(() => seen.push("drain"))
  await Promise.all([request("A"), request("B")])
  return seen.join(",")
}, { trace: true })
return [outer.outcomes[0].value, arrivals.outcomes.map(o => [o.value, o.schedule, o.steps.filter(s => s.task).map(s => s.task)]), Math.random() === first]
