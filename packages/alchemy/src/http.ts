import type { HttpEffect } from "alchemy/HttpEffect"
import { Effect, Schema as S } from "effect"
import * as Request from "effect/http/HttpServerRequest"
import * as Response from "effect/http/HttpServerResponse"
import type { CheckpointStore } from "./checkpoint.js"
import type { Sandbox } from "./sandbox.js"
import type { WakeScheduler } from "./scheduler.js"
import { CheckpointId, Limits, RootId } from "./schema.js"

const run = S.Struct({ code: S.NonEmptyString, input: S.optionalKey(S.Json), limits: S.optionalKey(Limits) })
const resume = S.Struct({ value: S.optionalKey(S.Json) })
const fork = S.Struct({ ...resume.fields, label: S.optionalKey(S.String) })
const fail = S.Struct({ error: S.Json })
const abort = S.Struct({ reason: S.optionalKey(S.Json) })
const body = <A>(schema: S.ConstraintDecoder<A, never>) => Request.schemaBodyJson(schema, { onExcessProperty: "error" })

export type ManagementAction = "run" | "resume" | "fork" | "fail" | "abort" | "tree" | "bytes"

export interface SandboxHttpOptions<R = never> {
  /** Management is denied unless this check explicitly grants the action. */
  readonly authorize?: (
    request: Request.HttpServerRequest, action: ManagementAction, id?: CheckpointId | RootId,
  ) => Effect.Effect<boolean, unknown, R>
  /** Optional additional restriction for binary exports. */
  readonly authorizeExport?: (request: Request.HttpServerRequest) => Effect.Effect<boolean>
}

export function makeSandboxWebhookRouter<R>(sandbox: Sandbox<R>): HttpEffect<R | CheckpointStore | WakeScheduler> {
  return router(sandbox, undefined, true)
}

export function makeSandboxManagementRouter<R, A = never>(
  sandbox: Sandbox<R>, options: SandboxHttpOptions<A> = {},
): HttpEffect<R | A | CheckpointStore | WakeScheduler> {
  return router(sandbox, options, false)
}

export function makeSandboxHttpRouter<R, A = never>(
  sandbox: Sandbox<R>, options: SandboxHttpOptions<A> = {},
): HttpEffect<R | A | CheckpointStore | WakeScheduler> {
  return router(sandbox, options, true)
}

function router<R, A>(
  sandbox: Sandbox<R>, options: SandboxHttpOptions<A> | undefined, webhooks: boolean,
): HttpEffect<R | A | CheckpointStore | WakeScheduler> {
  return Effect.gen(function* () {
    const req = yield* Request.HttpServerRequest
    const path = req.url.split("?")[0]
    const hook = /^\/webhooks\/([^/]+)$/.exec(path)
    if (webhooks && req.method === "POST" && hook) {
      const outcome = yield* sandbox.webhook(hook[1], yield* body(S.Json))
      return yield* Response.json({ _tag: outcome._tag }, { status: 202 })
    }
    if (!options) return Response.empty({ status: 404 })
    const allowed = (action: ManagementAction, id?: CheckpointId | RootId) =>
      options.authorize?.(req, action, id).pipe(Effect.catch(() => Effect.succeed(false))) ?? Effect.succeed(false)
    if (req.method === "POST" && path === "/run") {
      if (!(yield* allowed("run"))) return Response.empty({ status: 403 })
      const { code, ...args } = yield* body(run)
      return yield* Response.json(yield* sandbox.run(code, args))
    }
    const match = /^\/checkpoints\/([^/]+)\/([^/]+)$/.exec(path)
    if (!match) return Response.empty({ status: 404 })
    const [, raw, action] = match
    if (req.method === "GET" && action === "tree") {
      const root = yield* S.decodeUnknownEffect(RootId)(raw)
      if (!(yield* allowed(action, root))) return Response.empty({ status: 403 })
      return yield* Response.json(yield* sandbox.tree(root))
    }
    const id = yield* S.decodeUnknownEffect(CheckpointId)(raw)
    if (req.method === "GET" && action === "bytes") {
      if (!(yield* allowed(action, id)) || (options.authorizeExport && !(yield* options.authorizeExport(req)))) {
        return Response.empty({ status: 403 })
      }
      return Response.uint8Array((yield* sandbox.exportCheckpoint(id)).bytes, {
        contentType: "application/octet-stream", headers: { "cache-control": "no-store" },
      })
    }
    if (req.method === "POST" && (action === "resume" || action === "fork" || action === "fail" || action === "abort")) {
      if (!(yield* allowed(action, id))) return Response.empty({ status: 403 })
      switch (action) {
        case "resume": return yield* Response.json(yield* sandbox.resume(id, (yield* body(resume)).value))
        case "fork": {
          const { value, label } = yield* body(fork)
          return yield* Response.json(yield* sandbox.fork(id, value, { label }))
        }
        case "fail": return yield* Response.json(yield* sandbox.fail(id, (yield* body(fail)).error))
        case "abort": {
          yield* sandbox.abort(id, (yield* body(abort)).reason)
          return Response.empty({ status: 204 })
        }
      }
    }
    return Response.empty({ status: 404 })
  }).pipe(Effect.catch((error) => {
    switch (error._tag) {
      case "HttpServerError":
      case "SchemaError":
      case "SandboxConfigurationError": return Effect.succeed(Response.empty({ status: 400 }))
      case "WebhookSignatureError": return Effect.succeed(Response.empty({ status: 401 }))
      case "SandboxCapabilityDenied": return Effect.succeed(Response.empty({ status: 403 }))
      case "CheckpointNotFound": return Effect.succeed(Response.empty({ status: 404 }))
      case "CheckpointConflict": return Effect.succeed(Response.empty({ status: 409 }))
      default: return Effect.succeed(Response.empty({ status: 500 }))
    }
  }))
}
