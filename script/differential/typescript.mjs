// The host just records observable effects. It never consults the expected trace.
import { Host, Runtime } from "../../src/index.js"
import { setRoundTrip } from "../../src/runtime/execute.js"

setRoundTrip(process.env.FORKSCRIPT_ROUNDTRIP === "1")
const calls = []
let gcAt
let collections = 0
const runtime = Runtime.make({
  globals: (run) => ({
    probe: Host.fn(([n], call) => {
      if (calls.some(([key]) => key === call.key)) throw new Error("duplicate delivery")
      calls.push([call.key, n])
      run.metadata = [calls.length, call.key]
      if (gcAt === calls.length) {
        Bun.gc(true)
        collections++
      }
      return n + 1
    }),
  }),
})

export async function execute({ id, source, input }) {
  calls.length = 0
  gcAt = process.env.FORKSCRIPT_GC_STRESS === "1" ? input.gcAt : undefined
  const before = collections
  const result = await runtime.execute(source, { runId: id, bindings: { spec: input } })
  if (result.ok && gcAt && collections === before) throw new Error("no forced collection at a host edge")
  const loc = result.error?.location
  return {
    value: result.ok ? result.value : null,
    error: result.ok ? null : [result.error.kind, loc ? [loc.line, loc.column] : null, result.error.message],
    metadata: result.metadata,
    calls: calls.slice(),
    logs: result.logs ?? [],
    warnings: result.warnings?.map((item) => item.kind) ?? [],
    truncated: Boolean(result.truncated || result.valueTruncated),
  }
}
