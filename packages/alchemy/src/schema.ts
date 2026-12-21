import * as S from "effect/Schema"
import type { Diagnostic, Json, Runtime } from "forkscript/effect"

export const CheckpointId: S.brand<S.NonEmptyString, "CheckpointId"> = S.NonEmptyString.pipe(S.brand("CheckpointId"))
export type CheckpointId = typeof CheckpointId.Type

export const RootId: S.brand<S.NonEmptyString, "RootId"> = S.NonEmptyString.pipe(S.brand("RootId"))
export type RootId = typeof RootId.Type

export const BranchId: S.brand<S.NonEmptyString, "BranchId"> = S.NonEmptyString.pipe(S.brand("BranchId"))
export type BranchId = typeof BranchId.Type

export const SessionId: S.brand<S.NonEmptyString, "SessionId"> = S.NonEmptyString.pipe(S.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const SandboxName: S.brand<S.NonEmptyString, "SandboxName"> = S.NonEmptyString.pipe(S.brand("SandboxName"))
export type SandboxName = typeof SandboxName.Type

export const CheckpointStatus: S.Literals<readonly ["suspended", "running", "completed", "failed", "aborted"]> =
  S.Literals(["suspended", "running", "completed", "failed", "aborted"])
export type CheckpointStatus = typeof CheckpointStatus.Type

const positive = S.Int.check(S.isGreaterThan(0))
const natural = S.Int.check(S.isGreaterThanOrEqualTo(0))
export const Limits: S.Codec<Runtime.Limits> = S.Struct({
  timeoutMs: S.optionalKey(positive),
  maxOutputBytes: S.optionalKey(natural),
  maxLiveObjects: S.optionalKey(positive.check(S.isLessThanOrEqualTo(0xffff_ffff - 65_536))),
  maxValueDepth: S.optionalKey(positive.check(S.isLessThanOrEqualTo(256))),
})

// Delays and instants are milliseconds. Normalize guest durations before storing.
export type WakeTiming =
  | { readonly at: number }
  | { readonly after: number }
  | { readonly every: number }
  | { readonly cron: string; readonly timeZone?: string }

export const WakeTiming: S.Codec<WakeTiming> = S.Union([
  S.Struct({ at: positive }),
  S.Struct({ after: natural }),
  S.Struct({ every: positive }),
  S.Struct({ cron: S.NonEmptyString, timeZone: S.optionalKey(S.NonEmptyString) }),
])

const location = S.Struct({ line: positive, column: natural })
const diagnostic = S.Struct({
  kind: S.String, message: S.String, location: S.optionalKey(location), suggestions: S.optionalKey(S.Array(S.String)),
})

export type RunOutcome =
  | { readonly _tag: "Completed"; readonly value: Json; readonly truncated?: boolean }
  | { readonly _tag: "Failed"; readonly error: Diagnostic }
  | {
      readonly _tag: "Suspended"
      readonly checkpointId: CheckpointId
      readonly rootId: RootId
      readonly effect: string
      readonly payload?: Json
      readonly webhookUrl?: string
    }

export const RunOutcome: S.Codec<RunOutcome, unknown> = S.Union([
  S.TaggedStruct("Completed", { value: S.Json, truncated: S.optionalKey(S.Boolean) }),
  S.TaggedStruct("Failed", { error: diagnostic }),
  S.TaggedStruct("Suspended", {
    checkpointId: CheckpointId, rootId: RootId, effect: S.String,
    payload: S.optionalKey(S.Json), webhookUrl: S.optionalKey(S.String),
  }),
])

export type CheckpointOutcome = RunOutcome | { readonly _tag: "Aborted"; readonly reason?: Json }
export const CheckpointOutcome: S.Codec<CheckpointOutcome, unknown> = S.Union([
  RunOutcome, S.TaggedStruct("Aborted", { reason: S.optionalKey(S.Json) }),
])

export interface CheckpointRecord {
  readonly id: CheckpointId
  readonly rootId: RootId
  readonly parentId?: CheckpointId
  readonly branchId: BranchId
  readonly sandbox: SandboxName
  readonly effect: string
  readonly payload?: Json
  readonly status: CheckpointStatus
  readonly version: number
  readonly leaseUntil?: number
  readonly createdAt: number
  readonly location?: Diagnostic["location"]
  readonly limits: Runtime.Limits
  readonly timing?: WakeTiming
  readonly label?: string
  readonly input?: Json
  readonly outcome?: CheckpointOutcome
}

const recordFields = {
  id: CheckpointId, rootId: RootId, parentId: S.optionalKey(CheckpointId), branchId: BranchId,
  sandbox: SandboxName, effect: S.String, payload: S.optionalKey(S.Json),
  status: CheckpointStatus, version: natural, leaseUntil: S.optionalKey(natural), createdAt: natural,
  location: S.optionalKey(location), limits: Limits, timing: S.optionalKey(WakeTiming),
  label: S.optionalKey(S.String), input: S.optionalKey(S.Json), outcome: S.optionalKey(CheckpointOutcome),
}
export const CheckpointRecord: S.Codec<CheckpointRecord, unknown> = S.Struct(recordFields)

export interface CheckpointWithBytes {
  readonly record: CheckpointRecord
  readonly bytes: Uint8Array
}
export const CheckpointWithBytes: S.Codec<CheckpointWithBytes, unknown> =
  S.Struct({ record: CheckpointRecord, bytes: S.Uint8ArrayFromBase64Url })

export interface CheckpointTreeNode extends CheckpointRecord {
  readonly children: ReadonlyArray<CheckpointId>
}
export const CheckpointTreeNode: S.Codec<CheckpointTreeNode, unknown> =
  S.Struct({ ...recordFields, children: S.Array(CheckpointId) })
