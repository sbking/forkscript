const choose = Effect.op("choose")
const duplicate = Effect.op("duplicate")
const visited = Effect.shared(0)
const seen = Effect.shared(0)
const unique = Effect.handle(() => {
  const state = { actors: [{ steps: 0 }, { steps: 0 }] }
  for (let depth = 0; depth < 12; depth++) {
    visited.value++
    const actor = Effect.perform(choose)
    state.actors[actor].steps++
  }
  visited.value++
  if (state.actors[0].steps + state.actors[1].steps !== 12) throw Error("actor state leaked")
  const key = 1 << state.actors[0].steps
  if (seen.value & key) Effect.perform(duplicate)
  seen.value |= key
  return 1
}, {
  [choose](_, k) { return k.resume(0) + k.resume(1) },
  [duplicate](_, k) { k.abort(); return 0 },
})
if (unique !== 13 || visited.value !== 8191) throw Error("incomplete search")
return visited.value
