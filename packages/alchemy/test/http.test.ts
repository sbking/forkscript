import { expect, test } from "bun:test"
import { Effect, Schema as S } from "effect"
import * as Request from "effect/http/HttpServerRequest"
import * as Response from "effect/http/HttpServerResponse"
import { CheckpointStore, makeSandboxHttpRouter, makeSandboxManagementRouter, makeSandboxWebhookRouter, RunOutcome, Sandbox, WakeScheduler } from "../src/index.js"
import { FakeWakeScheduler, MemoryCheckpointStore } from "../src/testing/index.js"

async function fixture() {
  const sandbox = await Effect.runPromise(Sandbox.make("http", {
    continuationKey: "http-test", webhook: { key: "webhook-test", baseUrl: "https://example.test/", allowFork: true },
  }))
  const router = makeSandboxHttpRouter(sandbox, {
    authorize: (request, action) => Effect.succeed(
      request.headers.authorization === (action === "bytes" ? "Bearer export" : "Bearer test")),
  })
  const store = MemoryCheckpointStore.make()
  const scheduler = FakeWakeScheduler.make()
  const request = async (path: string, body?: unknown, authorization = "Bearer test", handler = router) => {
    const web = new globalThis.Request(new URL(path, "https://example.test").href, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body),
    })
    const response = await Effect.runPromise(handler.pipe(
      Effect.provideService(Request.HttpServerRequest, Request.fromWeb(web)),
      Effect.provideService(CheckpointStore, store),
      Effect.provideService(WakeScheduler, scheduler),
      Effect.scoped,
    ))
    return Response.toWeb(response)
  }
  const start = async (code: string) => {
    const response = await request("/run", { code, input: 7 })
    expect(response.status).toBe(200)
    const outcome = S.decodeUnknownSync(RunOutcome)(await response.json())
    if (outcome._tag !== "Suspended") throw new Error(JSON.stringify(outcome))
    return { ...outcome, path: "/checkpoints/" + outcome.checkpointId }
  }
  return { request, start, sandbox }
}

test("HttpEffect routes validated requests, gates binary exports, and exposes the checkpoint lineage", async () => {
  const { request, start } = await fixture()
  expect((await request("/run", { code: 1 })).status).toBe(400)
  expect((await request("/run", { code: "return 1", limits: { timeoutMs: -1 } })).status).toBe(400)
  expect((await request("/checkpoints/unknown/resume", {})).status).toBe(404)
  const root = await start('return input + Alchemy.suspend("step")')
  expect((await request(root.path + "/bytes")).status).toBe(403)
  const bytes = await request(root.path + "/bytes", undefined, "Bearer export")
  expect(bytes.headers.get("content-type")).toBe("application/octet-stream")
  expect((await bytes.arrayBuffer()).byteLength).toBeGreaterThan(32)
  expect(await (await request(root.path + "/fork", { value: 10, label: "alt" })).json())
    .toEqual({ _tag: "Completed", value: 17 })
  expect(await (await request(root.path + "/resume", { value: 3 })).json()).toEqual({ _tag: "Completed", value: 10 })
  expect((await request(root.path + "/resume", {})).status).toBe(409)
  expect(await (await request("/checkpoints/" + root.rootId + "/tree")).json())
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ id: root.checkpointId, status: "completed" }),
      expect.objectContaining({ label: "alt", parentId: root.checkpointId }),
    ]))
  const failure = await start('try { Alchemy.suspend("step") } catch (e) { return e }')
  expect(await (await request(failure.path + "/fail", { error: "rejected" })).json())
    .toEqual({ _tag: "Completed", value: "rejected" })
  const sleeper = await start('Alchemy.sleep(1000)')
  expect((await request(sleeper.path + "/abort", { reason: "cancelled" })).status).toBe(204)
  expect((await request(sleeper.path + "/resume", {})).status).toBe(409)
})

test("webhooks deliver a JSON body once for resume and repeatedly for fork", async () => {
  const { request, start } = await fixture()
  for (const mode of ["fork", "resume"]) {
    const { webhookUrl } = await start(`return Alchemy.waitForWebhook("request", { mode: "${mode}" })`)
    if (!webhookUrl) throw new Error("missing signed webhook URL")
    expect((await request(webhookUrl + "x", {})).status).toBe(401)
    const response = await request(webhookUrl, { accepted: true }, "")
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ _tag: "Completed" })
    expect((await request(webhookUrl, { accepted: false })).status).toBe(mode === "fork" ? 202 : 409)
  }
})

test("management fails closed and the public router reveals only the webhook outcome tag", async () => {
  const { request, start, sandbox } = await fixture()
  const publicOnly = makeSandboxWebhookRouter(sandbox)
  const manage = makeSandboxManagementRouter(sandbox, { authorize: () => Effect.succeed(true) })
  for (const path of ["/run", ...["resume", "fork", "fail", "abort", "tree", "bytes"].map(a => "/checkpoints/x/" + a)]) {
    const body = /tree|bytes/.test(path) ? undefined : {}
    expect((await request(path, body, "", publicOnly)).status).toBe(404)
    expect((await request(path, body, "")).status).toBe(403)
    expect((await request(path, body, "", makeSandboxManagementRouter(sandbox))).status).toBe(403)
    expect((await request(path, body, "", makeSandboxHttpRouter(sandbox))).status).toBe(403)
  }
  for (const [code, tag] of [
    ['return Alchemy.waitForWebhook("next", { payload: "secret" })', "Suspended"],
    ['return "private result"', "Completed"],
    ['throw new Error("private failure")', "Failed"],
  ]) {
    const { webhookUrl } = await start('Alchemy.waitForWebhook("first"); ' + code)
    expect((await request(webhookUrl!, {}, "", manage)).status).toBe(404)
    const response = await request(webhookUrl!, {}, "", publicOnly)
    expect(response.status).toBe(202)
    const result = await response.json()
    expect(result).toEqual({ _tag: tag })
    for (const key of ["webhookUrl", "value", "payload", "error"]) expect(result).not.toHaveProperty(key)
  }
})
