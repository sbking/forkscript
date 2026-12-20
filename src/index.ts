// A confined, resumable JavaScript interpreter: hosts give programs functions through `Host` and run them with `Runtime.make`.
export { Host } from "./host-function.js"
export { Runtime, type Result } from "./runtime.js"
export { StreamingResponse } from "./streaming-response.js"
export { fromBytes, SnapshotError, toBytes, type Snapshot, type SnapshotHeader } from "./snapshot/snapshot.js"
export { globalNames } from "./runtime/globals.js"
export type { Diagnostic, DiagnosticKind } from "./runtime/model.js"
export type { Json } from "./data.js"
export { parseProgram, type Run } from "./runtime/execute.js"
export { formatLocation, HostFailure } from "./runtime/model.js"
export { moduleName } from "./runtime/modules.js"
// The typed SDK for guest programs written in TypeScript: the same names and types as `forkscript/effect`.
export {
  ForkScript,
  type AnyFxNamespace,
  type Cap,
  type CollectArray,
  type Collected,
  type CollectorAnswer,
  type CollectorImpl,
  type CollectorOut,
  type Continuation,
  type ContinuationGlobal,
  type ForkProgram,
  type ForkProgramBrand,
  type FxDefineOptions,
  type FxGlobal,
  type FxNamespace,
  type FxOp,
  type FxOperations,
  type FxPipeline,
  type FxShape,
  type GuestContext,
  type HandleOptions,
  type HandlerImpl,
  type HandlerLayer,
  type IdentityReturn,
  type InterceptImpl,
  type Jsonify,
  type PromiseExplorationOptions,
  type PromiseJobStep,
  type PromiseInterleaving,
  type PromiseExplorationReport,
  type ReservedFxName,
  type ResourceGuard,
  type ResourceGuardOptions,
  type SharedCell,
  type StackCaps,
  type StackTransforms,
  type UnknownResult,
} from "./sdk.js"
