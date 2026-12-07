import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { connectHarness, HarnessError, type RunLimits, type SubmitRequest } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { agentRef, eventually, nodeCredentials, rejects } from "./fixtures/node.js";

const defaults = (maxActions: number, maxFrames = 100): RunLimits => ({
  maxDepth: 8, maxActions, maxFrames, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null,
});
async function fixture(t: TestContext, initial: RunLimits, maximum?: Partial<RunLimits>) {
  const directory = mkdtempSync(join(tmpdir(), "harness-submit-defaults-"));
  const databasePath = join(directory, "domain.sqlite");
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getCommand", "client.getRunByRequestKey");
  const authentication = new StaticAuthentication(credentials);
  const clock = new ManualClock(1_000);
  const base = { databasePath, authentication,
    node: { clock, sessionTTLms: 1_000, assignmentTTLms: 100, heartbeatMs: 100, pollMs: 1 },
    preparation: { prepareTimeoutMs: 500, retryAfterMs: 20, pollMs: 1 } };
  let service = await startCoordinator({ ...base, limits: { defaultLimits: initial }, maxRunLimits: maximum });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const sessions: Awaited<ReturnType<typeof connectHarness>>[] = [];
  async function closeSessions() { for (const session of sessions.splice(0).reverse()) await session.close(); }
  t.after(async () => {
    await closeSessions(); observer.close(); await service.close();
    assert.equal(dirname(directory), tmpdir());
    assert(basename(directory).startsWith("harness-submit-defaults-"));
    rmSync(directory, { recursive: true, force: true });
  });
  return { observer,
    async session(token = "alice-token") {
      const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => token });
      sessions.push(session); return session;
    },
    async restart(current: RunLimits, maxRunLimits?: Partial<RunLimits>) {
      await closeSessions(); await service.close();
      service = await startCoordinator({ ...base, limits: { defaultLimits: current }, maxRunLimits });
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function startNode(f: Fixture) {
  const worker = await f.session("worker-token");
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(): never { throw new Error("T05 must not run advance"); } });
  await node.start(); return node;
}
async function leavePending(f: Fixture, request: SubmitRequest) {
  const client = await f.session();
  const controller = new AbortController();
  const waiting = client.client.submit(request, { signal: controller.signal, timeoutMs: 5_000 }).then(value => ({ value }), error => ({ error }));
  await eventually(() => f.observer.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === "pending" || false,
    "submit pending before the coordinator defaults change");
  controller.abort();
  const result = await waiting;
  assert("error" in result && result.error instanceof HarnessError && result.error.info.disposition === "uncertain");
}

test("T05 pending submit resolves current defaults at admission, preserves overrides and fixes applied limits", async t => {
  const f = await fixture(t, defaults(100));
  await (await startNode(f)).stop({ mode: "interrupt", timeoutMs: 500 });
  const request: SubmitRequest = { requestKey: "pending-defaults", agent: agentRef, input: "valid", config: null, limits: { maxFrames: 7 } };
  await leavePending(f, request);
  await f.restart(defaults(200, 80));
  const client = await f.session();
  assert.equal((await client.client.getCommand({ requestKey: request.requestKey }))?.status, "pending");
  await startNode(f);
  const receipt = await client.client.submit(request);
  const accepted = await client.client.getRun({ runID: receipt.runID });
  assert.deepEqual(accepted.limits, { ...defaults(200, 80), maxFrames: 7 });
  await f.restart(defaults(300, 60));
  const replay = await f.session();
  assert.deepEqual(await replay.client.submit(request), receipt);
  assert.deepEqual((await replay.client.getRun({ runID: receipt.runID })).limits, accepted.limits);
  assert.deepEqual((await replay.client.getCommand({ requestKey: request.requestKey }))?.result, receipt);
  assert.equal(f.observer.query("SELECT count(*) n FROM runs")[0]!.n, 1);
});

test("T05 pending submit rechecks the current deployment maximum and durably rejects without a Run", async t => {
  const f = await fixture(t, defaults(100), { maxActions: 100 });
  await (await startNode(f)).stop({ mode: "interrupt", timeoutMs: 500 });
  const request: SubmitRequest = { requestKey: "pending-maximum", agent: agentRef, input: "valid", config: null, limits: { maxActions: 90, maxFrames: 7 } };
  await leavePending(f, request);
  await f.restart(defaults(40), { maxActions: 50 });
  await startNode(f);
  const client = await f.session();
  await assert.rejects(client.client.submit(request), rejects("LIMIT_EXCEEDED"));
  const command = await client.client.getCommand({ requestKey: request.requestKey });
  assert.equal(command?.status, "rejected");
  assert.equal(command?.error?.code, "LIMIT_EXCEEDED");
  assert.deepEqual(command?.error?.details, { field: "maxActions", minimum: 1, maximum: 50 });
  assert.equal(await client.client.getRunByRequestKey({ requestKey: request.requestKey }), null);
  await assert.rejects(client.client.submit(request), rejects("LIMIT_EXCEEDED"));
  assert.equal(f.observer.query("SELECT count(*) n FROM runs")[0]!.n, 0);
});
