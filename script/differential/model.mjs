// The model has no VM, codec, parser, compiler or host imports. Integers here are
// small enough to compute all buffer stores using ordinary exact arithmetic.
export const version = "worlds-v1"
export const widths = [4, 5, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65]

function stream(seed, salt) {
  let state = ((seed ^ salt) + 0x9e3779b9) >>> 0
  return (limit) => {
    let z = (state = (state + 0x9e3779b9) >>> 0)
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad)
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97)
    return ((z ^ (z >>> 15)) >>> 0) % limit
  }
}

const pair = (reverse) => (reverse ? [1, 0] : [0, 1])
const ops = ["view", "byte", "cell", "field", "key", "builder", "share", "callback"]

export function generate(seed) {
  const work = stream(seed, 0xd1b54a35)
  const order = stream(seed, 0xabc98389)
  const ids = stream(seed, 0x8cb92ba7)
  const fault = stream(seed, 0x97c29b3a)
  const gc = stream(seed, 0xa5438bb9)
  const scenario = seed % 16
  const gen = () => {
    // Random commands plus a complete primitive tour. The delivery, exception
    // and guard cleanup cannot be optimized out, including at the smallest widths.
    const names = [...ops, "builder", "builder", ...Array.from({ length: 7 }, () => ops[work(ops.length)])]
    for (let n = names.length; n > 1; n--) {
      const i = order(n)
      ;[names[n - 1], names[i]] = [names[i], names[n - 1]]
    }
    names.splice(fault(names.length + 1), 0, "throw")
    names.splice(order(names.length + 1), 0, "host")
    return names.map((name) => [name, name === "throw" ? fault(1024) : work(240) + 1, work(3)])
  }
  return {
    seed,
    scenario,
    id: ids(1_000_000) + 10,
    object: ids(1_000_000) + 2_000_000,
    tokens: [ids(100000), ids(100000) + 100000],
    first: work(254) + 1,
    drift: work(60) + 1,
    clock: order(10000),
    isolate: (scenario & 1) === 0,
    generator: !!(scenario & 2),
    dict: !!(scenario & 4),
    lazy: !!(scenario & 8),
    order: pair(order(2)),
    wakes: pair(order(2)),
    delays: [1 + order(13), 1 + order(13)],
    width: widths[work(widths.length)],
    prefix: "r".repeat(19 + work(3)),
    reason: "fault-" + fault(4096),
    gcAt: 1 + gc(2),
    actions: [gen(), gen()],
  }
}

function capture(s) {
  return Object.freeze({ ...s, raw: Object.freeze([...s.raw]), keys: Object.freeze([...s.keys]) })
}

// Returning a fresh graph for every operation means the parent's before-image is
// always available, even if the running VM would have shared or trailed a write.
function transition(state, command) {
  const [name, x, at] = command
  const { local, shared, outside, cost } = state
  let next = { ...state, signal: null, cost: cost + 1 }
  const set = (fields) => {
    next.local = { ...local, ...fields }
  }
  switch (name) {
    case "view": {
      const raw = local.raw.slice()
      const word = x * 257 + 3
      raw[2 + at] = word % 256
      raw[3 + at] = Math.floor(word / 256)
      set({ raw })
      break
    }
    case "byte":
      set({ raw: local.raw.with(2 + at, x) })
      break
    case "cell":
      set({ cell: local.cell + x })
      break
    case "field":
      set({ n: local.n + x })
      break
    case "key":
      set({ keys: local.keys.with(at, x) })
      break
    case "builder":
      set({ text: local.text + "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[x % 26] })
      break
    case "share":
      next = { ...next, shared: shared + x, outside: (outside + x) % 256 }
      break
    case "callback": {
      const left = (x + local.cell) % 251
      next.signal = [left, (left + 2) % 251]
      break
    }
    case "throw":
      next.signal = ["thrown", x]
      set({ n: local.n + 1 })
      break
    case "host": {
      const input = state.owner + x
      const key = state.runId + ":" + state.calls.length
      const calls = [...state.calls, [key, input]]
      next = {
        ...next,
        calls,
        metadata: [calls.length, key],
        logs: [...state.logs, "call-" + (input + 1)],
        signal: input + 1,
      }
      break
    }
    default:
      throw new Error("unknown command " + name)
  }
  return next
}

const tags = (id) => [
  "tag",
  "hole",
  ["undefined"],
  ["number", "-0"],
  ["number", "Infinity"],
  ["number", "-Infinity"],
  ["number", "NaN"],
  ["bigint", "" + id],
  ["utf16", 55296, 97],
  false,
]

export function model(p, runId) {
  const value = []
  const row = (...items) => value.push(items)
  row("init", p.id, p.clock, p.first)
  const root = capture({ n: p.first, raw: [p.first, 0, 0, 0, 0, 0, 0, 0], keys: [1, 2, 3], cell: 0, text: p.prefix })
  row("allocate", p.object, root.text.length, p.width, true, !p.dict)
  row("capture", p.id, root.n, p.generator)
  const worlds = new Map([[p.object, { from: null, frozen: root }]])
  let current = { runId, shared: 0, outside: p.first, cost: 0, calls: [], logs: [], metadata: null }
  let parent = root
  for (const side of p.order) {
    const token = p.tokens[side]
    if (worlds.has(token) || current.owner != null) throw new Error("duplicate or overlapping owner")
    parent = { ...parent, n: parent.n + p.drift, raw: parent.raw.with(5, p.drift + side) }
    // Register locals resume from the saved frame in either mode. Only heap cells,
    // objects and byte stores follow the handler's isolation setting.
    const local = p.isolate ? capture(root) : { ...parent, text: root.text }
    worlds.set(token, { from: p.object, frozen: local })
    current = { ...current, owner: token, local }
    row("resume", token, local.n, local.cell, local.raw[5], local.text.length, p.generator)
    row("views", token, true, true, true, 1, 2, local.raw[2])
    for (const [i, op] of p.actions[side].entries()) {
      const next = transition(current, op)
      if (next.cost <= current.cost || worlds.get(next.owner).from !== p.object)
        throw new Error("stale owner or budget")
      current = next
      const l = current.local
      const visible = p.isolate ? parent : l
      row(
        op[0],
        token,
        i,
        current.signal,
        l.n,
        l.cell,
        current.shared,
        current.outside,
        l.text,
        ...l.keys,
        p.width,
        l.raw,
        true,
        true,
        visible.n,
        visible.raw[2],
        visible.raw[5],
        visible.keys[0],
        !p.isolate,
      )
    }
    const done = current.local
    row("release", token, done.text.length)
    row("return", [token, done.n, done.cell, done.text, done.raw[2]])
    if (!p.isolate) parent = done
    row("parent", parent.n, parent.raw[2], parent.raw[5], current.shared, current.outside)
    current = { ...current, owner: null }
    worlds.delete(token)
  }
  row("acquire", p.id)
  row("park", p.id)
  row("abort", p.reason)
  for (const action of ["finally-inner", "finally-outer"]) row(action)
  row("guard", p.reason)
  row("refused", true, "TypeError")
  const pending = new Map(p.tokens.map((id, i) => [id, i]))
  for (const token of p.tokens) row("enqueue", token, p.clock)
  const replies = []
  let now = p.clock
  for (const i of p.wakes) {
    const token = p.tokens[i]
    if (pending.get(token) !== i) throw new Error("double settlement or lost handler")
    now += p.delays[i]
    replies[i] = now + i
    pending.delete(token)
    row("deliver", token, now)
  }
  row("drain", replies, true)
  value.push(tags(p.id))
  if (pending.size || worlds.size !== 1 || current.owner !== null) throw new Error("retained work")
  return {
    value,
    error: null,
    metadata: current.metadata,
    calls: current.calls,
    logs: current.logs,
    warnings: [],
    truncated: false,
  }
}
