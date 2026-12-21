const r = Fx.explorePromisesReport(async () => {
  const p = Promise.reject("shared")
  Fx.enqueueTask("a", () => {})
  Fx.enqueueTask("b", () => {})
  return { p }
})
const [first, second] = r.outcomes.map(o => o.value.p)
// Before late handlers
if (handlers & 1) first.catch(() => 0)
if (handlers & 2) second.catch(() => 0)
return [r.outcomes.length, first !== second]
