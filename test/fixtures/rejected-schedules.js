const run = async () => {
  const offline = new Promise((_, reject) => Fx.enqueueTask("offline", () => reject(Error("offline"))))
  const success = new Promise(resolve => Fx.enqueueTask("success", () => resolve(1)))
  return Promise.race([offline, success])
}
const summarize = o => [o.schedule, o.rejected ? o.value.message : o.value]
const results = []
const explore = options => Fx.explorePromisesReport(run, options)
for (const trace of [false, true]) {
  const report = explore({ trace })
  results.push(report.outcomes.map(summarize))
  for (const item of report.outcomes) {
    const replay = explore({ trace, replay: item.schedule }).outcomes[0]
    if (JSON.stringify(summarize(replay)) !== JSON.stringify(summarize(item)) ||
        JSON.stringify(replay.steps) !== JSON.stringify(item.steps)) throw Error("replay drift")
  }
}
for (const direct of [Fx.runDelimited, Fx.explorePromises]) {
  try { direct(async () => { throw Error("direct") }) }
  catch (error) { results.push(error.message) }
}
return results
