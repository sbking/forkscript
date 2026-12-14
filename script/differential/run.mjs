// Run after building the Rust example. Both adapters receive the same source and
// bindings. A compressed record can be replayed without any engine-generated oracle.
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { isDeepStrictEqual as equal } from "node:util"
import { gzipSync } from "node:zlib"
import { generate, model, version } from "./model.mjs"
import { execute } from "./typescript.mjs"

const [start = 0, count = 100, stride = 1] = process.argv.slice(2).map(Number)
assert([start, count, stride].every(Number.isSafeInteger) && start >= 0 && count > 0 && stride > 0)
const mode = process.env.VARIANT ?? "default"
assert(["default", "reverse", "isolate", "buffer", "dictionary"].includes(mode))
const out = process.env.OUT
const source = readFileSync(new URL("./guest.js", import.meta.url), "utf8")
const binary = process.env.DIFFERENTIAL_BIN ?? "rust/target/release/examples/differential"
const makeCase = (seed) => {
  const input = generate(seed)
  if (mode === "reverse") input.order.reverse()
  if (mode === "dictionary") input.dict = !input.dict
  if (mode === "isolate") input.isolate = !input.isolate
  if (mode === "buffer") input.lazy = !input.lazy
  return { id: "seed-" + seed, source, input }
}
function rust(batch) {
  const result = spawnSync(binary, [], {
    input: batch.map((v) => JSON.stringify(v)).join("\n") + "\n",
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.status !== 0 || result.stderr) {
    throw new Error("Rust exit " + result.status + ": " + (result.error ?? result.stderr))
  }
  const rows = result.stdout
    .trimEnd()
    .split("\n")
    .map((x) => JSON.parse(x))
  assert.equal(rows.length, batch.length)
  return rows
}

const observations = ["error", "value", "calls", "logs", "metadata", "warnings", "truncated"]
function difference(want, got) {
  for (const key of observations) {
    if (equal(want[key], got[key])) continue
    if (key !== "value" || !Array.isArray(got.value)) {
      return { key, want: want[key], got: got[key], kind: key + ":" + (got.error?.[0] ?? "") }
    }
    const step = want.value.findIndex((v, i) => !equal(v, got.value[i]))
    const pos = step < 0 ? want.value.length : step
    const expected = want.value[pos]
    const actual = got.value[pos]
    const column = expected?.findIndex((v, i) => !equal(v, actual?.[i]))
    return { key, step: pos, want: expected, got: actual, kind: [expected?.[0], actual?.[0], column].join(":") }
  }
}

async function shrink(test, engine, kind) {
  let sample = test,
    probes = 0
  const reproduce = async (input) => {
    const trial = { ...test, input }
    probes++
    const want = model(input, trial.id)
    const got = engine === "rust" ? rust([trial])[0] : await execute(trial)
    if (difference(want, got)?.kind !== kind) return false
    sample = trial
    return true
  }
  // Standard ddmin, preserving the original side of every command.
  let items = test.input.actions.flatMap((list, side) => list.map((op) => ({ side, op })))
  for (let n = 2; items.length; ) {
    let smaller = false
    const step = Math.ceil(items.length / n)
    for (let i = 0; i < items.length; i += step) {
      const keep = [...items.slice(0, i), ...items.slice(i + step)]
      const actions = [0, 1].map((s) => keep.filter((x) => x.side === s).map((x) => x.op))
      if (await reproduce({ ...sample.input, actions })) {
        items = keep
        n = Math.max(n - 1, 2)
        smaller = true
        break
      }
    }
    if (smaller) continue
    if (n >= items.length) break
    n = Math.min(items.length, n * 2)
  }
  for (const width of [4, 5, 8, 16, 32, 64])
    if (width < sample.input.width && (await reproduce({ ...sample.input, width }))) break
  for (const value of ["", "x", "x".repeat(20)])
    if (value.length < sample.input.prefix.length && (await reproduce({ ...sample.input, prefix: value }))) break
  for (const k of ["generator", "dict", "lazy", "isolate"])
    if (sample.input[k]) await reproduce({ ...sample.input, [k]: false })
  for (const k of ["order", "wakes"]) if (sample.input[k][0] !== 0) await reproduce({ ...sample.input, [k]: [0, 1] })
  return { probes, sample }
}

// Independent controls for complete outcomes at both adapters. The stored corpus
// is checked in addition to the state machine, never used to generate its results.
async function controls() {
  const raw = readFileSync(new URL("../../test/differential-effects-corpus.json", import.meta.url))
  const examples = JSON.parse(raw)
  assert(new Set(examples.map((c) => c.name)).size === examples.length && examples.length >= 49)
  const diagnostics = Array.from({ length: 128 }, (_, i) => {
    const name = ["TypeError", "Error", "RangeError", "ReferenceError"][i % 4]
    const line = (i % 13) + 1
    const code = "\n".repeat(line - 1) + "throw new " + name + '("fault-' + i + '")'
    const error = ["ExecutionFailure", [line, 7], name + ": fault-" + i + "\n    at <program>:" + line + ":7"]
    return { name: "fault-" + i, code, expected: null, error }
  })
  const cases = [...examples, ...diagnostics]
  const tests = cases.map(({ name, code }) => ({ id: "control-" + name, source: code, input: {} }))
  const native = rust(tests)
  for (const [i, test] of tests.entries()) {
    const result = await execute(test)
    assert.deepEqual(result, native[i], test.id)
    assert.deepEqual(result.error, cases[i].error ?? null, test.id)
    assert.deepEqual(result.value, cases[i].expected, test.id)
  }
  return {
    corpus: examples.length,
    corpusSha256: createHash("sha256").update(raw).digest("hex"),
    diagnostics: diagnostics.length,
  }
}

const counts = {}
const hit = (name) => {
  counts[name] = (counts[name] ?? 0) + 1
}
const digest = createHash("sha256")
const header = {
  version,
  start,
  count,
  stride,
  mode,
  roundtrip: process.env.FORKSCRIPT_ROUNDTRIP === "1",
  gc: process.env.FORKSCRIPT_GC_STRESS === "1",
  revision: process.env.REVISION,
  sourceHash: createHash("sha256").update(source).digest("hex"),
  adapterHash: createHash("sha256").update(readFileSync(binary)).digest("hex"),
}
if (out) writeFileSync(out + ".jsonl.gz", gzipSync(JSON.stringify(header) + "\n"), { flag: "wx" })
for (let base = 0; base < count; base += 50) {
  const batch = Array.from({ length: Math.min(50, count - base) }, (_, n) => makeCase(start + (base + n) * stride))
  const native = rust(batch)
  const records = []
  for (const [i, test] of batch.entries()) {
    const p = test.input
    const expected = model(p, test.id)
    const ts = await execute(test)
    const rs = native[i]
    assert.equal(expected.value.length, 64)
    for (const [engine, got] of [
      ["ts", ts],
      ["rust", rs],
    ]) {
      const diff = difference(expected, got)
      if (!diff) continue
      const failure = { header, test, engine, diff, expected, ts, rs }
      if (out) writeFileSync(out + ".failure.json", JSON.stringify(failure))
      console.error(JSON.stringify({ seed: p.seed, engine, diff, ts: ts.error, rust: rs.error }).slice(0, 3000))
      const reduced = await shrink(test, engine, diff.kind)
      if (out) writeFileSync(out + ".minimal.json", JSON.stringify(reduced, null, 2))
      console.error(JSON.stringify({ ...reduced.sample.input, probes: reduced.probes }))
      process.exit(1)
    }
    assert(equal(ts, rs))
    assert.equal(ts.calls.length, 2)
    const rows = ts.value
    hit("scenario-" + p.scenario)
    hit(p.isolate ? "isolated" : "sharing")
    const views = rows.filter((r) => r[0] === "views" && r[2] && r[3] && r[4] && r[5] === 1 && r[6] === 2)
    if (p.isolate && p.lazy && views.length === 2) hit("lazy-child-open")
    if (p.isolate && views.length === 2 && rows.some((r) => r[0] === "view" && r[14])) hit("alias-routes")
    if (p.dict && p.width <= 64 && rows[1][5] === false && rows[1][3] === p.width && rows.some((r) => r[0] === "key"))
      hit("dictionary")
    if (p.prefix.length <= 21 && rows.some((r) => r[0] === "builder" && r[8].length > 21)) hit("builder")
    if (rows[2][3] && rows[2][0] === "capture" && rows.filter((r) => r[0] === "resume" && r[6]).length === 2)
      hit("parked-generator")
    if (rows.some((r) => r[0] === "finally-inner") && rows.filter((r) => r[0] === "guard").length === 1)
      hit("abort-finally")
    if (rows.find((r) => r[0] === "deliver")[1] === p.tokens[1]) hit("reversed-settlements")
    // All three traces are identical at this point. Retain one lossless copy.
    const record = JSON.stringify([p, ts]) + "\n"
    const hash = createHash("sha256").update(record).digest("hex")
    digest.update(hash)
    records.push(record)
  }
  if (out) appendFileSync(out + ".jsonl.gz", gzipSync(records.join(""), { level: 1 }))
  if (base % 500 === 0) console.error("verified", base + batch.length, "of", count)
}
const result = {
  ...header,
  controls: start === 0 ? await controls() : undefined,
  transitions: count * 64,
  counts,
  sha256: digest.digest("hex"),
}
if (out) writeFileSync(out + ".json", JSON.stringify(result, null, 2))
console.log(JSON.stringify(result))
