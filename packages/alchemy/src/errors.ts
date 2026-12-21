import type * as Cause from "effect/Cause"
import * as S from "effect/Schema"
import { CheckpointId, CheckpointStatus, SandboxName, SessionId } from "./schema.js"

// Explicit bases keep the schema constructors available under isolatedDeclarations.
type Tagged<Self, Tag extends string, Fields extends S.Struct.Fields> =
  S.Class<Self, S.TaggedStruct<Tag, Fields>, Cause.YieldableError>

const SandboxCapabilityDeniedBase: Tagged<SandboxCapabilityDenied, "SandboxCapabilityDenied", {
  readonly sandbox: typeof SandboxName
  readonly binding: S.String
  readonly targets: S.$Array<S.String>
}> = S.TaggedError<SandboxCapabilityDenied>()("SandboxCapabilityDenied", {
  sandbox: SandboxName,
  binding: S.String,
  targets: S.Array(S.String),
})
export class SandboxCapabilityDenied extends SandboxCapabilityDeniedBase {
  override get message(): string { return `Sandbox ${this.sandbox} cannot use ${this.binding} on ${this.targets.join(', ')}` }
}

const CheckpointNotFoundBase: Tagged<CheckpointNotFound, "CheckpointNotFound", {
  readonly checkpointId: typeof CheckpointId
}> = S.TaggedError<CheckpointNotFound>()("CheckpointNotFound", {
  checkpointId: CheckpointId,
})
export class CheckpointNotFound extends CheckpointNotFoundBase {
  override get message(): string { return `Checkpoint ${this.checkpointId} was not found` }
}

const CheckpointConflictBase: Tagged<CheckpointConflict, "CheckpointConflict", {
  readonly checkpointId: typeof CheckpointId
  readonly expectedVersion: S.Int
  readonly status: typeof CheckpointStatus
  readonly actualStatus: S.optionalKey<typeof CheckpointStatus>
  readonly actualVersion: S.Int
}> = S.TaggedError<CheckpointConflict>()("CheckpointConflict", {
  checkpointId: CheckpointId,
  expectedVersion: S.Int,
  status: CheckpointStatus,
  actualStatus: S.optionalKey(CheckpointStatus),
  actualVersion: S.Int,
})
export class CheckpointConflict extends CheckpointConflictBase {
  override get message(): string { return `Checkpoint ${this.checkpointId} is ${this.status} at version ${this.actualVersion}, expected suspended at ${this.expectedVersion}` }
}

const CheckpointStoreErrorBase: Tagged<CheckpointStoreError, "CheckpointStoreError", {
  readonly operation: S.String
  readonly cause: S.Unknown
}> = S.TaggedError<CheckpointStoreError>()("CheckpointStoreError", {
  operation: S.String,
  cause: S.Unknown,
})
export class CheckpointStoreError extends CheckpointStoreErrorBase {
  override get message(): string { return `Checkpoint storage failed during ${this.operation}` }
}

const WakeSchedulerErrorBase: Tagged<WakeSchedulerError, "WakeSchedulerError", {
  readonly checkpointId: typeof CheckpointId
  readonly operation: S.String
  readonly cause: S.Unknown
}> = S.TaggedError<WakeSchedulerError>()("WakeSchedulerError", {
  checkpointId: CheckpointId,
  operation: S.String,
  cause: S.Unknown,
})
export class WakeSchedulerError extends WakeSchedulerErrorBase {
  override get message(): string { return `Could not ${this.operation} wake for ${this.checkpointId}` }
}

const WebhookSignatureErrorBase: Tagged<WebhookSignatureError, "WebhookSignatureError", {
  readonly reason: S.Literals<readonly ["invalid", "expired", "sandbox"]>
}> = S.TaggedError<WebhookSignatureError>()("WebhookSignatureError", {
  reason: S.Literals(["invalid", "expired", "sandbox"]),
})
export class WebhookSignatureError extends WebhookSignatureErrorBase {
  override get message(): string { return `Webhook token rejected (${this.reason})` }
}

const SessionStoreErrorBase: Tagged<SessionStoreError, "SessionStoreError", {
  readonly sessionId: typeof SessionId
  readonly operation: S.String
  readonly cause: S.Unknown
}> = S.TaggedError<SessionStoreError>()("SessionStoreError", {
  sessionId: SessionId,
  operation: S.String,
  cause: S.Unknown,
})
export class SessionStoreError extends SessionStoreErrorBase {
  override get message(): string { return `Session ${this.sessionId} storage failed during ${this.operation}` }
}

const SandboxConfigurationErrorBase: Tagged<SandboxConfigurationError, "SandboxConfigurationError", {
  readonly detail: S.String
}> = S.TaggedError<SandboxConfigurationError>()("SandboxConfigurationError", {
  detail: S.String,
})
export class SandboxConfigurationError extends SandboxConfigurationErrorBase {
  override get message(): string { return `Invalid sandbox configuration (${this.detail})` }
}

const SandboxExecutionErrorBase: Tagged<SandboxExecutionError, "SandboxExecutionError", {
  readonly sandbox: typeof SandboxName
  readonly cause: S.Unknown
}> = S.TaggedError<SandboxExecutionError>()("SandboxExecutionError", {
  sandbox: SandboxName,
  cause: S.Unknown,
})
export class SandboxExecutionError extends SandboxExecutionErrorBase {
  override get message(): string { return `Sandbox ${this.sandbox} execution failed` }
}

export type SandboxError =
  | SandboxCapabilityDenied
  | CheckpointNotFound
  | CheckpointConflict
  | CheckpointStoreError
  | WakeSchedulerError
  | WebhookSignatureError
  | SandboxConfigurationError
  | SandboxExecutionError
