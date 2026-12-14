// Runs as guest JavaScript on both VMs. Every row records a transition after it happens.
const trace = []
const Pick = Fx.op("Pick"),
  Stop = Fx.op("Stop"),
  Reply = Fx.op("Reply")
const shared = Fx.shared(0)
const outer = new Uint8Array([spec.first])
let parent
let inGenerator = false
trace.push(["init", spec.id, spec.clock, outer[0]])
const branch = Fx.handle(
  () => {
    const bytes = new Uint8Array(8)
    bytes[0] = spec.first
    const local = { n: spec.first, bytes, keys: {} }
    const map = new Map([["bytes", bytes]])
    const path = [local, bytes]
    let cell = 0
    const touch = (d) => (cell += d)
    let text = spec.prefix
    if (!spec.lazy) void bytes.buffer
    for (let i = 0; i < spec.width; i++) local.keys["p" + i] = i
    if (spec.dict)
      Object.defineProperty(local.keys, "p0", { configurable: true, enumerable: true, writable: false, value: 0 })
    parent = local
    trace.push([
      "allocate",
      spec.object,
      text.length,
      Object.keys(local.keys).length,
      local.bytes === path[1],
      Object.getOwnPropertyDescriptor(local.keys, "p0").writable,
    ])
    function* choices() {
      inGenerator = true
      yield Fx.perform(Pick, spec.id)
    }
    const response = spec.generator ? choices().next() : null
    const side = response ? response.value : Fx.perform(Pick, spec.id)
    const token = spec.tokens[side]
    const guard = Fx.guard({
      name: "lease",
      onAbort() {
        trace.push(["revived", token])
      },
    })
    trace.push(["resume", token, local.n, cell, bytes[5], text.length, response !== null && !response.done])
    const left = new DataView(path[0].bytes.buffer, 1, 6)
    const right = new Uint8Array(map.get("bytes").buffer, 2, 4)
    trace.push([
      "views",
      token,
      left.buffer === right.buffer,
      right.buffer === bytes.buffer,
      path[1] === map.get("bytes"),
      left.byteOffset,
      right.byteOffset,
      bytes[2],
    ])
    const ops = spec.actions[side]
    for (let i = 0; i < ops.length; i++) {
      const [op, x, at] = ops[i]
      let signal = null
      switch (op) {
        case "view":
          left.setUint16(at + 1, x * 257 + 3, true)
          break
        case "byte":
          right[at] = x
          break
        case "cell":
          touch(x)
          break
        case "field":
          path[0].n += x
          break
        case "key":
          local.keys["p" + (at + 1)] = x
          break
        case "builder":
          text += String.fromCharCode(65 + (x % 26))
          break
        case "share":
          shared.value += x
          outer[0] += x
          break
        case "throw":
          try {
            throw x
          } catch (e) {
            signal = ["thrown", e]
          } finally {
            local.n++
          }
          break
        case "host":
          signal = probe(token + x)
          console.log("call-" + signal)
          break
        case "callback":
          signal = [x, x + 1].map((v, j) => (v + j + cell) % 251)
          break
      }
      trace.push([
        op,
        token,
        i,
        signal,
        local.n,
        cell,
        shared.value,
        outer[0],
        text,
        local.keys.p1,
        local.keys.p2,
        local.keys.p3,
        Object.keys(local.keys).length,
        [bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7]],
        left.getUint8(at + 1) === right[at],
        map.get("bytes") === path[1],
        parent.n,
        parent.bytes[2],
        parent.bytes[5],
        parent.keys.p1,
        parent === local,
      ])
    }
    guard.release()
    trace.push(["release", token, text.length])
    return [token, local.n, cell, text, bytes[2]]
  },
  {
    [Pick](id, k) {
      trace.push(["capture", id, parent.n, inGenerator])
      return k
    },
  },
  { isolate: spec.isolate },
)

const kept = []
for (const side of spec.order) {
  parent.n += spec.drift
  parent.bytes[5] = spec.drift + side
  const result = branch.resume(side)
  kept.push(result)
  trace.push(["return", result])
  trace.push(["parent", parent.n, parent.bytes[2], parent.bytes[5], shared.value, outer[0]])
}
const aborted = Fx.handle(
  () => {
    const g = Fx.guard({
      name: "handle",
      onAbort(r) {
        trace.push(["guard", r])
      },
    })
    trace.push(["acquire", spec.id])
    try {
      try {
        Fx.perform(Stop, spec.id)
      } catch (_) {
        trace.push(["caught-abort"])
      } finally {
        trace.push(["finally-inner"])
      }
    } finally {
      trace.push(["finally-outer"])
    }
    g.release()
  },
  {
    [Stop](id, k) {
      trace.push(["park", id])
      trace.push(["abort", spec.reason])
      k.abort(spec.reason)
      k.abort("duplicate")
      try {
        k.resume(0)
      } catch (e) {
        trace.push(["refused", k.aborted, e.name])
      }
      return k.aborted
    },
  },
)

const deliver = []
const pending = [0, 1].map(
  (i) =>
    new Promise((resolve) => {
      deliver[i] = resolve
    }),
)
const work = [0, 1].map((i) =>
  Fx.handle(
    async () => {
      trace.push(["enqueue", spec.tokens[i], spec.clock])
      const v = await pending[i]
      return Fx.perform(Reply, v)
    },
    {
      [Reply](v, k) {
        trace.push(["deliver", spec.tokens[i], v])
        return k.resume(v + i)
      },
    },
  ),
)
let now = spec.clock
for (const i of spec.wakes) deliver[i]((now += spec.delays[i]))
const replies = await Promise.all(work)
trace.push(["drain", replies, aborted])
const holes = [, undefined]
const obs = (v) => {
  if (v === undefined) return ["undefined"]
  if (typeof v === "bigint") return ["bigint", String(v)]
  if (Object.is(v, -0)) return ["number", "-0"]
  if (typeof v === "number" && !Number.isFinite(v)) return ["number", String(v)]
  return ["utf16", v.charCodeAt(0), v.charCodeAt(1)]
}
trace.push([
  "tag",
  0 in holes ? "present" : "hole",
  obs(holes[1]),
  obs(-0),
  obs(Infinity),
  obs(-Infinity),
  obs(NaN),
  obs(BigInt(spec.id)),
  obs("\ud800a"),
  kept[0] === kept[1],
])
return trace
