async function exercise(order, fixed) {
  const pending = new Map()
  const retired = Promise.withResolvers()
  const replacement = Promise.withResolvers()
  let calls = 0
  const load = () => ++calls === 1 ? retired.promise : replacement.promise
  async function read(key) {
    const existing = pending.get(key)
    if (existing) return await existing
    const request = load()
    pending.set(key, request)
    try {
      const value = await request
      return value
    } catch (error) {
      throw error
    } finally {
      if (!fixed || pending.get(key) === request) pending.delete(key)
    }
  }
  const old = read("item")
  pending.delete("item")
  const fresh = read("item")
  let retry
  for (const event of order) {
    if (event === "R") {
      retired.resolve("stale")
      await old
    }
    if (event === "F") {
      replacement.resolve("new")
      await fresh
    }
    if (event === "N") retry = read("item")
  }
  const result = await retry
  return [calls, result]
}
