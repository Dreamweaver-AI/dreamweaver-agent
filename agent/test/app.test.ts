import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { HarnessError } from "@dreamweaver_ai/agent/harness";
import { AgentClientError, defineAgent, defineTool, type WaitResult } from "@dreamweaver_ai/agent";
import { createAgentApp, type AgentApp } from "@dreamweaver_ai/agent/app";
import * as appEntry from "@dreamweaver_ai/agent/app";
import { modelFixture } from "../../examples/agent/fixture.js";
import { delegate } from "../../examples/agent/strategies.js";

const wait = { timeoutMs: 20_000, poll: { initialMs: 20, maxMs: 100 } };
function succeeded(result: WaitResult) {
  if (result.kind !== "completed") assert.fail(`Expected completed, received ${result.kind}`);
  if (result.outcome.kind !== "succeeded") assert.fail(`Expected succeeded, received ${result.outcome.kind}`);
  return result.outcome.value;
}
const echo = defineAgent({ ref: { id: "test.app.echo", version: "1" }, strategy: {
  ref: { id: "test.app.strategy", version: "1" },
  create(env) { return { ref: env.agent, validateInput() {}, validateOutput() {}, advance({ run }) {
    return { kind: "complete", remainingActions: "cancel", outcome: run.input === "fail"
      ? { kind: "failed", error: { code: "TEST_FAILURE", message: "Expected failure", details: null } }
      : { kind: "succeeded", value: run.input } };
  } }; },
} });
async function workspace(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "dw-app-"));
  const apps: AgentApp[] = [];
  t.after(async () => { try { for (const app of apps) await app.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  return { directory, apps };
}

test("app assembles the standard client, preserves task identity and closes idempotently", { timeout: 30_000 }, async t => {
  const { directory, apps } = await workspace(t), dataDirectory = join(directory, "created", "nested");
  const app = await createAgentApp({ agent: echo, dataDirectory }); apps.push(app);
  assert.deepEqual(Object.keys(appEntry), ["createAgentApp"]);
  assert.deepEqual(Object.keys(app).sort(), ["client", "close", "dataDirectory"]);
  const target = app.client.agent(echo.ref);
  assert.equal(app.dataDirectory, dataDirectory);
  assert.deepEqual(succeeded(await target.invoke({ requestKey: "hello", input: { hello: true } }, { wait })), { hello: true });
  const [first, duplicate] = await Promise.all([
    target.start({ requestKey: "business-1", input: "persisted" }), target.start({ requestKey: "business-1", input: "persisted" }),
  ]);
  assert.equal(first.id, duplicate.id);
  assert.equal((await first.wait(wait)).kind, "completed");
  await assert.rejects(target.start({ requestKey: "business-1", input: "changed" }),
    error => error instanceof AgentClientError && error.requestKey === "business-1" && error.harness?.code === "REQUEST_CONFLICT");
  const a = await target.start({ requestKey: "new-a", input: "new" }), b = await target.start({ requestKey: "new-b", input: "new" });
  assert.notEqual(a.id, b.id); assert.notEqual(a.requestKey, b.requestKey);
  await Promise.all([a.wait(wait), b.wait(wait)]);
  const [closed, closedAgain] = await Promise.all([app.close(), app.close()]);
  assert.equal(closed.stopped, true); assert.deepEqual(closedAgain, closed);
  await assert.rejects(target.start({ requestKey: "after-close", input: "after close" }),
    error => error instanceof AgentClientError && error.operation === "start" && error.requestKey === "after-close");
  const reopened = await createAgentApp({ agent: echo, dataDirectory }); apps.push(reopened);
  assert.equal((await reopened.client.agent(echo.ref).start({ requestKey: "business-1", input: "persisted" })).id, first.id);
  assert.deepEqual((await reopened.client.run(first.id).get()).outcome, { kind: "succeeded", value: "persisted" });
});

test("standard client requires explicit identity, returns business failures and preserves wait errors", { timeout: 30_000 }, async t => {
  const { directory, apps } = await workspace(t);
  const app = await createAgentApp({ agent: echo, dataDirectory: directory }); apps.push(app);
  const target = app.client.agent(echo.ref);
  const failed = await target.invoke({ requestKey: "failed-business", input: "fail" }, { wait });
  assert.equal(failed.kind, "completed");
  if (failed.kind === "completed") assert.deepEqual(failed.outcome,
    { kind: "failed", error: { code: "TEST_FAILURE", message: "Expected failure", details: null } });
  await assert.rejects(target.start({ input: "missing key" } as never),
    error => error instanceof AgentClientError && error.requestKey === null && error.harness?.code === "INVALID_ARGUMENT");
  const run = await target.start({ requestKey: "wait-errors", input: "valid" });
  await assert.rejects(run.wait({ timeoutMs: -1 }), error => error instanceof AgentClientError
    && error.harness?.code === "INVALID_ARGUMENT" && error.runID === run.id && error.requestKey === "wait-errors");
  await assert.rejects(run.wait({ signal: AbortSignal.abort() }), error => error instanceof AgentClientError
    && error.harness?.code === "CALL_ABORTED" && error.runID === run.id && error.requestKey === "wait-errors");
  assert.equal(succeeded(await run.wait(wait)), "valid");
  assert.equal((await run.get()).cancelRequested, false);
});

test("local app compiles delegates and grants their actual dependencies", { timeout: 30_000 }, async t => {
  const { directory, apps } = await workspace(t);
  const parent = defineAgent({ ref: { id: "test.app.parent", version: "1" }, delegates: { child: echo.ref }, strategy: delegate });
  await assert.rejects(createAgentApp({ agent: parent, dataDirectory: directory }),
    error => error instanceof HarnessError && error.info.code === "VERSION_UNAVAILABLE");
  const app = await createAgentApp({ agent: parent, additionalAgents: [echo], dataDirectory: directory }); apps.push(app);
  assert.equal(succeeded(await app.client.agent(parent.ref).invoke({ requestKey: "delegated", input: "delegated" }, { wait })), "delegated");
  assert.equal(await app.client.agent(echo.ref).invoke({ requestKey: "direct-child", input: "direct" }, { wait }).then(r =>
    r.kind === "completed" && r.outcome.kind === "succeeded" ? r.outcome.value : r.kind), "direct");
});

test("startup failure releases the domain, and provider defaults support a real tool roundtrip", { timeout: 40_000 }, async t => {
  const fixture = await modelFixture();
  t.after(() => fixture.close());
  const { directory, apps } = await workspace(t);
  let calls = 0;
  const tool = defineTool({ ref: { id: "test.app.tool", version: "1" }, name: "echo", description: "Echo text",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
    outputSchema: { type: "string" }, effect: { kind: "read" }, async execute(input) { calls++; return (input as { text: string }).text; } });
  const agent = defineAgent({ ref: { id: "test.app.model", version: "1" }, model: { provider: "fixture", name: "fixture-model" }, tools: [tool] });
  const provider = { protocol: "openai-responses" as const, accountIdentity: "fixture", apiKey: "test-only", baseURL: fixture.url,
    allowInsecureHTTP: true, models: { "fixture-model": {} } };
  await assert.rejects(createAgentApp({ agent, dataDirectory: directory, providers: { fixture: provider } }),
    error => error instanceof HarnessError && error.info.code === "INVALID_ARGUMENT");
  const app = await createAgentApp({ agent, dataDirectory: directory, providers: { fixture: {
    ...provider, models: { "fixture-model": { features: { tools: "supported" } } },
  } } }); apps.push(app);
  const target = app.client.agent(agent.ref);
  const answer = succeeded(await target.invoke({ requestKey: "model-tool", input: "hello" }, { wait }));
  assert.equal((answer as { text: string }).text, "hello"); assert.equal(calls, 1); assert.equal(fixture.requests.length, 2);
  succeeded(await target.invoke({ requestKey: "model-tool", input: "hello" }, { wait }));
  assert.equal(calls, 1); assert.equal(fixture.requests.length, 2);
});

test("timeout and blocked results preserve task handles; waiting never resubmits or cancels", { timeout: 40_000 }, async t => {
  const fixture = await modelFixture();
  t.after(() => fixture.close());
  const { directory, apps } = await workspace(t);
  const agent = defineAgent({ ref: { id: "test.app.wait", version: "1" }, model: { provider: "fixture", name: "fixture-model" } });
  const app = await createAgentApp({ agent, dataDirectory: directory, providers: { fixture: {
    protocol: "anthropic-messages", accountIdentity: "fixture", apiKey: "test-only", baseURL: fixture.url, allowInsecureHTTP: true,
    models: { "fixture-model": {} },
  } } }); apps.push(app);
  const target = app.client.agent(agent.ref);
  const timedOut = await target.invoke({ requestKey: "held", input: "hold-fixture" }, { wait: { timeoutMs: 0 } });
  if (timedOut.kind !== "timeout") assert.fail(`Expected timeout, received ${timedOut.kind}`);
  const deadline = Date.now() + 10_000;
  while (!fixture.held && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(fixture.held); fixture.release();
  const handle = app.client.run(timedOut.runID);
  assert.equal((await handle.wait(wait)).kind, "completed");
  assert.equal((await handle.get()).cancelRequested, false); assert.equal(fixture.requests.length, 1);
  const unknown = await target.invoke({ requestKey: "unknown", input: "unknown-fixture" }, { wait });
  if (unknown.kind !== "blocked") assert.fail(`Expected blocked, received ${unknown.kind}`);
  const blocked = app.client.run(unknown.run.id);
  await blocked.cancel({ requestKey: "cancel-unknown", reason: "Stop this task" });
  // Acceptance is not completion; wait() may still truthfully observe the old blocked state.
  const cancelDeadline = Date.now() + 10_000;
  let cancelled = await blocked.get();
  while (!cancelled.outcome && Date.now() < cancelDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
    cancelled = await blocked.get();
  }
  assert.equal(cancelled.outcome?.kind, "cancelled");
  const observed = await target.invoke({ requestKey: "unknown", input: "unknown-fixture" }, { wait });
  assert.equal(observed.kind === "completed" && observed.outcome.kind, "cancelled");
  assert.equal(fixture.requests.length, 2);
});
