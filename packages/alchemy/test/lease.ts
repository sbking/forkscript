import { expect } from "bun:test"
import { Effect } from "effect"
import { BranchId, CheckpointId, type CheckpointStoreService, RootId, SandboxName } from "../src/index.js"

export function exerciseLease(store: CheckpointStoreService) {
  return Effect.gen(function* () {
    const sandbox = SandboxName.make("lease")
    const id = CheckpointId.make("lease")
    const bytes = Uint8Array.of(123)
    yield* store.create({
      sandbox, id, rootId: RootId.make(id), branchId: BranchId.make("original"),
      effect: "pause", limits: {}, createdAt: 1,
    }, bytes)
    const claim = (version: number, now: number) =>
      store.claimForResume(sandbox, id, version, undefined, { now, leaseMs: 10 })
    expect((yield* claim(0, 10)).record).toMatchObject({ version: 1, leaseUntil: 20 })
    for (const action of [claim(1, 19), claim(0, 20)]) {
      expect(yield* Effect.flip(action)).toMatchObject({ _tag: "CheckpointConflict", actualStatus: "running", actualVersion: 1 })
    }
    expect(yield* claim(1, 20)).toMatchObject({ record: { version: 2, leaseUntil: 30 }, bytes })
    expect(yield* Effect.flip(store.complete(sandbox, id, 1, { _tag: "Aborted" })))
      .toMatchObject({ _tag: "CheckpointConflict", actualStatus: "running", actualVersion: 2 })
    yield* store.complete(sandbox, id, 2, { _tag: "Completed", value: 42 })
    expect((yield* store.exportBytes(sandbox, id)).record.leaseUntil).toBeUndefined()
    expect(yield* Effect.flip(claim(3, 30))).toMatchObject({ _tag: "CheckpointConflict", actualStatus: "completed" })
  })
}
