// The Effect API: host functions may return Effects, whose requirements join the runtime's environment, and runs are
// Effects. Needs the `effect` peer dependency.
export { Host } from "./host-function.js"
export { Runtime } from "./runtime.js"
import { Runtime as EffectRuntime, type Globals, type Options, type Services } from "./runtime.js"

/** Convenience Effect TS EffScript runtime preset with TypeScript guest stripping enabled by default. */
export const EffScript = {
  make: <const G extends Globals = {}, const E extends Globals = {}>(
    options: Options<G, E> = {},
  ): EffectRuntime.Runtime<Services<G> | Services<E>> => EffectRuntime.make({ typescript: true, ...options }),
}
export { StreamingResponse } from "../streaming-response.js"
export { fromBytes, SnapshotError, toBytes, type Snapshot, type SnapshotHeader } from "../snapshot/snapshot.js"
export { globalNames } from "../runtime/globals.js"
export type { Diagnostic, DiagnosticKind } from "../runtime/model.js"
export type { Json } from "../data.js"
export { parseProgram, type Run } from "../runtime/execute.js"
export { formatLocation, HostFailure } from "../runtime/model.js"
export { moduleName } from "../runtime/modules.js"
