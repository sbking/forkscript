import { Host, toBytes } from "../../src/index.js"
import { makeSetup } from "../../src/runtime/options.js"
import { CellSession } from "../../src/runtime/session.js"
import { getActiveWorld } from "../../src/world.js"
import { deepStrictEqual as eq, strictEqual as is, ok } from "node:assert"
import { createHash } from "node:crypto"
import { writeFileSync, appendFileSync } from "node:fs"

// Run two independently owned cells against eager data and a faulting store.
// Compare their host journals, quiescent owner tables and restored results.
const out = process.env.OUT
const start = Number(process.env.GEN_START ?? 0),
  count = Number(process.env.GEN_COUNT ?? 1000)
ok(out && Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(count) && count > 0)
const lines = out + "/schedules.ndjson"
writeFileSync(lines, "", { flag: "wx" })
const histogram = {},
  seen = new Set()
const record = (name, cond) => {
  if (cond) histogram[name] = (histogram[name] ?? 0) + 1
}
const digest = (s) => createHash("sha256").update(s).digest("hex")
function stream(seed, key) {
  let state = (Math.imul(seed + 17, 0x9e3779b9) ^ key) >>> 0
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), state | 1)
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61)
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
}
function plan(seed) {
  const work = stream(seed, 77),
    order = stream(seed, 9349),
    fault = stream(seed, 513),
    ids = stream(seed, 1103)
  const pair = () => (order(2) ? [1, 0] : [0, 1])
  return {
    seed,
    labels: ["A" + ids(1e7), "B" + ids(1e7)],
    start: pair(),
    resume: pair(),
    deliver: pair(),
    cold: work(5000),
    total: work(200),
    base: [work(60000), work(60000)],
    deltas: [1 + work(36), 37 + work(36)],
    host: [work(7000), work(7000)],
    cancel: fault(3) === 0 ? order(2) : -1,
    checkpoint: fault(2) === 1,
    reverseShots: order(2) === 1,
    refuse: fault(2) === 1,
    delay: fault(4),
    reorderFaults: fault(2) === 1,
  }
}
const source = "function step(n: number) { return n + cold.n }"
const body = `
  Promise.reject("warn-" + label)
  return await Fx.handle(async () => {
    return await Fx.handle(async () => {
      const data = new Uint16Array([init, 0])
      const view = new Uint16Array(data.buffer, 0, 1)
      const base: number = await park(index)
      const delta = Fx.perform("pick")
      data[0] += delta
      const id = await Promise.resolve().then(() => key())
      const sum = flip ? total + step(delta) : step(delta) + total
      console.log(label + ":" + data[0])
      return [label, view[0], base, id, sum, step.toString()]
    }, { async pick(_, k) { return [await k.resume(one), await k.resume(two)] } })
  }, { unused(_, k) { return k.resume(0) } })`
const defer = () => Promise.withResolvers()
const trace = []
function state(s, live, stage) {
  const vm = s.ctx.vm,
    h = vm.hosts,
    q = vm.scheduler
  const owners = Array.from(h.cellRunIds.values()).sort()
  trace.push([stage, owners, [...h.cellNextIds.values()], q.unhandledTags.size, h.running.size])
  eq(owners, [...live].sort(), stage)
  eq([...h.cellNextIds.keys()].sort(), [...h.cellRunIds.keys()].sort(), stage)
  for (const tag of q.unhandledTags.values()) ok(h.cellRunIds.has(tag), stage)
  for (const tag of vm.cellOutcomes.keys()) ok(h.cellRunIds.has(tag), stage)
  for (const call of h.running.values()) ok(h.cellRunIds.has(call.tag), stage)
  eq(q.unhandled.size, q.unhandledTags.size, stage)
  is(getActiveWorld(), 0, stage)
  if (live.length) {
    eq(
      Array.from(h.cellNextIds.values()),
      live.map(() => 1),
      stage,
    )
    eq(q.unhandledTags.size, live.length, stage)
    eq(h.running.size, live.length, stage)
  } else {
    eq(
      [
        s.active.size,
        vm.frames.length,
        h.inbox.length,
        h.queued.length,
        q.parked.size,
        vm.cellOutcomes.size,
        q.unhandled.size,
        q.unhandledTags.size,
        h.running.size,
        s.inflightFaults.size,
        vm.handlerDepth,
        vm.abortDepth,
        vm.activeWorld,
      ],
      Array(13).fill(0),
      stage,
    )
    eq([vm.activeTag, h.input, h.blocked, q.activeDelimited], [undefined, undefined, undefined, undefined], stage)
    is(q.hasJobs, false, stage)
  }
}
async function scenario(p, faulted) {
  const { labels, checkpoint } = p,
    actions = [],
    starts = [],
    waits = [],
    cancels = [],
    keys = [],
    blobs = new Map(),
    reads = [],
    raw = []
  const ds = p.reverseShots ? [p.deltas[1], p.deltas[0]] : p.deltas
  const store = {
    put(bytes) {
      const key = "blob-" + blobs.size
      blobs.set(key, bytes.slice())
      return key
    },
    async get(k) {
      reads.push(k)
      for (let i = 0; i <= p.delay; i++) await Promise.resolve()
      return blobs.get(k)
    },
  }
  const slots = Array.from({ length: 2 }, () => [defer(), defer()]),
    gates = [defer(), defer()]
  let gen = 0,
    captured = 0,
    writes = 0
  const setup = makeSetup({
    typescript: true,
    globalObject: { name: "realm", undeclaredAssignment: "create" },
    globals: (run) => ({
      park: Host.durableFn({
        start: ([i], call) => {
          starts.push(call.key)
          return { i, key: call.key }
        },
        wait: (v, call) => {
          waits.push([v.key, call.key])
          slots[v.i][gen].resolve()
          return gates[v.i].promise
        },
        cancel: (v, call) => {
          cancels.push([v.key, call.key])
        },
      }),
      key: Host.fn((_, call) => {
        keys.push(call.key)
        return [run.id, call.key]
      }),
      poke: () => {
        captured++
        return 7
      },
      rhs: Host.fn(() => {
        writes++
        return p.deltas[0]
      }),
    }),
    fx: () => ({
      retain: Host.fx(() => {
        captured++
        return 2
      }),
    }),
  })
  let s = CellSession.create(setup, { runId: "base", store })
  const x = await s.runCell("const cold = {n: " + p.cold + "}; realm.total = " + p.total + "; null", {
    runId: "init",
    typescript: false,
  })
  is(x.ok, true)
  is((await s.runCell(source, { runId: "typed" })).ok, true)
  if (faulted) {
    const unloaded = await s.unload(["cold", "realm"])
    eq([...unloaded.unloaded].sort(), ["cold", "realm"])
  }
  s = CellSession.restore(setup, toBytes(s.save()), { store })
  eq(reads, [])
  const abort = [new AbortController(), new AbortController()]
  const run = (program, i) =>
    program.run({ signal: abort[i].signal }).catch((e) => {
      if (e.name === "Interrupted") return "cancelled"
      throw e
    })
  for (const i of p.start) {
    const opts = {
      runId: labels[i],
      bindings: { label: labels[i], index: i, init: p.base[i], one: ds[0], two: ds[1], flip: p.reorderFaults },
    }
    raw[i] = run(s.cellProgram(body, opts), i)
  }
  await Promise.all(slots.map((s) => s[gen].promise))
  state(s, labels, "both parked")
  eq(
    starts,
    p.start.map((i) => labels[i] + ":0"),
  )
  eq(reads, [])
  if (p.refuse) {
    const no = await s.runCell('return Fx.perform("retain", { get value(){ return poke() } })', { runId: "refusal" })
    is(no.ok, false)
    ok(no.error.message.includes("cannot capture a persistent session"), no.error.message)
    is(captured, 0)
    state(s, labels, "refused")
  }
  if (checkpoint) {
    const saved = await s.suspend()
    eq(saved.ok, "suspended")
    is(await raw[0], saved)
    is(await raw[1], saved)
    eq(cancels, [])
    gen++
    const restored = CellSession.resume(setup, toBytes(saved.state), { store })
    s = restored.session
    eq(
      restored.programs.map((x) => x.runId),
      p.start.map((i) => labels[i]),
    )
    for (const i of p.resume) raw[i] = run(restored.programs.find((x) => x.runId === labels[i]).program, i)
    await Promise.all(slots.map((s) => s[gen].promise))
    state(s, labels, "both reattached")
    eq(
      starts,
      p.start.map((i) => labels[i] + ":0"),
    )
  }
  eq(
    waits,
    [...p.start, ...(checkpoint ? p.resume : [])].map((i) => [labels[i] + ":0", labels[i] + ":0"]),
  )
  let live = [...labels]
  for (const i of p.deliver) {
    const name = labels[i]
    if (i === p.cancel) {
      abort[i].abort()
      const rec = await raw[i]
      is(rec, "cancelled")
      gates[i].resolve(999999)
      await Promise.resolve()
      actions.push([name, "cancelled"])
    } else {
      gates[i].resolve(p.host[i])
      const answer = await raw[i]
      is(answer.ok, true, JSON.stringify(answer))
      eq(
        answer.value,
        ds.map((d, q) => [name, p.base[i] + d, p.host[i], [name, name + ":" + (q + 1)], p.total + p.cold + d, source]),
      )
      eq(
        answer.logs,
        ds.map((d) => name + ":" + (p.base[i] + d)),
      )
      is(answer.warnings?.length, 1)
      ok(answer.warnings[0].message.includes("Uncaught warn-" + name), JSON.stringify(answer.warnings))
      actions.push([name, answer.value, answer.logs, answer.warnings[0].message])
    }
    live = live.filter((k) => k !== name)
    state(s, live, "after " + name)
  }
  eq(
    starts,
    p.start.map((i) => labels[i] + ":0"),
  )
  eq(cancels, p.cancel < 0 ? [] : [[labels[p.cancel] + ":0", labels[p.cancel] + ":0"]])
  eq(
    keys,
    p.deliver.filter((i) => i !== p.cancel).flatMap((i) => [labels[i] + ":1", labels[i] + ":2"]),
  )
  is(reads.length, faulted ? 2 : 0)
  is(new Set(reads).size, reads.length)
  s = CellSession.restore(setup, toBytes(s.save()), { store })
  const last = await s.runCell("return [typeof label, typeof index, key(),total,step(0),step.toString()]", {
    runId: "probe",
  })
  eq(last.value, ["undefined", "undefined", ["probe", "probe:0"], p.total, p.cold, source])
  is(last.warnings, undefined)
  state(s, [], "probe")
  const declaration = await s.runCell("let saved = {n:" + p.cold + "}; let sharedAlias = saved; null", {
    runId: "location",
  })
  is(declaration.ok, true)
  if (faulted) {
    const x = await s.unload(["saved", "sharedAlias"])
    eq([...x.unloaded].sort(), ["saved", "sharedAlias"])
    is(x.keys.length, 1)
    s = CellSession.restore(setup, toBytes(s.save()), { store })
    is(s.bindings().find((b) => b.name === "sharedAlias").loaded, false)
    is(reads.length, 2)
  }
  // The first reference to the unloaded island is the assignment itself.
  // A retried instruction must not re-run rhs or destroy its aliased sibling.
  const written = await s.runCell("sharedAlias = rhs(); null", { runId: "write" })
  is(written.ok, true)
  is(writes, 1)
  is(reads.length, faulted ? 3 : 0)
  s = CellSession.restore(setup, toBytes(s.save()), { store })
  const check = await s.runCell("return [sharedAlias, saved.n]", { runId: "read-back" })
  eq(check.value, [p.deltas[0], p.cold])
  is(writes, 1)
  is(reads.length, faulted ? 3 : 0)
  state(s, [], "released")
  return { starts, waits, cancels, keys, actions, probe: last.value, written: check.value }
}
for (let i = start; i < start + count; i++) {
  const p = plan(i)
  trace.length = 0
  try {
    const eager = await scenario(p, false)
    const reference = trace.slice()
    trace.length = 0
    const late = await scenario(p, true)
    eq(late, eager)
    eq(trace, reference)
    const sig = digest(JSON.stringify({ p, reference, eager }))
    ok(!seen.has(sig))
    seen.add(sig)
    record("checkpoint", p.checkpoint)
    record("uninterrupted", !p.checkpoint)
    record("cancel-and-late-response", p.cancel >= 0)
    record("refused-host-capture", p.refuse)
    record("reversed-deliveries", p.deliver[0] !== p.start[0])
    record("reattach-reversed", p.checkpoint && p.start[0] !== p.resume[0])
    record("two-shots-both-complete", p.cancel < 0)
    record("fault-on-write", true)
    record("two-restartable-faults", true)
    record("idle-owner-tables-cleared", true)
    appendFileSync(lines, JSON.stringify({ p, reference, eager, sig }) + "\n")
  } catch (e) {
    console.error(JSON.stringify({ plan: p, trace }))
    throw e
  }
}
const result = { generator: "mulberry32-4-streams-v1", start, count, executions: 2 * count, histogram }
writeFileSync(out + "/stats.json", JSON.stringify(result, null, 2))
console.log(JSON.stringify(result))
