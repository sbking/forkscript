import * as Context from "effect/Context"
import type { Effect, Option } from "effect"
import type { Json } from "forkscript/effect"
import type { CheckpointConflict, CheckpointNotFound, CheckpointStoreError, WakeSchedulerError } from "./errors.js"
import type {
  BranchId, CheckpointId, CheckpointOutcome, CheckpointRecord, CheckpointWithBytes, RootId, SandboxName, WakeTiming,
} from "./schema.js"

export type NewCheckpoint = Omit<CheckpointRecord, "status" | "version" | "leaseUntil" | "outcome">
export interface ClaimOptions {
  readonly now: number
  readonly leaseMs: number
}

export interface NewBranch {
  readonly id: CheckpointId
  readonly branchId: BranchId
  readonly createdAt: number
  readonly input?: Json
  readonly label?: string
}

type ReadError = CheckpointStoreError | CheckpointNotFound
type WriteError = ReadError | CheckpointConflict

/** Implementations must scope every read and transition to the supplied sandbox. */
export interface CheckpointStoreService {
  /** Insert immutable bytes and suspended metadata at version zero, never overwrite. */
  readonly create: (record: NewCheckpoint, bytes: Uint8Array) => Effect.Effect<CheckpointRecord, WriteError>
  /** Optional atomic create + wake schedule for transactional stores (e.g. Cloudflare DO SQLite + alarms). */
  readonly createScheduled?: (
    record: NewCheckpoint & { readonly timing: WakeTiming }, bytes: Uint8Array,
  ) => Effect.Effect<CheckpointRecord, WriteError | WakeSchedulerError>
  readonly get: (sandbox: SandboxName, id: CheckpointId) => Effect.Effect<Option.Option<CheckpointWithBytes>, CheckpointStoreError>
  /** Atomically claim a suspended record or an expired running lease at exactly this version. */
  readonly claimForResume: (
    sandbox: SandboxName, id: CheckpointId, expectedVersion: number, input?: Json, options?: ClaimOptions,
  ) => Effect.Effect<CheckpointWithBytes, WriteError>
  /** Atomically verify parent and insert a running child pointing at its bytes. Never claim the parent. */
  readonly createForkChild: (
    sandbox: SandboxName, parentId: CheckpointId, child: NewBranch,
  ) => Effect.Effect<CheckpointWithBytes, WriteError>
  /** Only a running record with this version may finish. A nested suspension links to a new record. */
  readonly complete: (
    sandbox: SandboxName, id: CheckpointId, version: number, outcome: CheckpointOutcome,
  ) => Effect.Effect<void, WriteError>
  readonly listTree: (sandbox: SandboxName, rootId: RootId) => Effect.Effect<ReadonlyArray<CheckpointRecord>, CheckpointStoreError>
  readonly exportBytes: (sandbox: SandboxName, id: CheckpointId) => Effect.Effect<CheckpointWithBytes, ReadError>
}

export interface CheckpointStore { readonly CheckpointStore: unique symbol }
export const CheckpointStore: Context.Service<CheckpointStore, CheckpointStoreService> =
  Context.Service("@forkscript/alchemy/CheckpointStore")
