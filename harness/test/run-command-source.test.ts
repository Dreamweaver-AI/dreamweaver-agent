import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("cancel of a completed Run retains its original large result through a small receipt", { timeout: 10000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const value = "x".repeat(192_000);
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "complete", outcome: { kind: "succeeded", value }, remainingActions: "cancel" };
  } });
  await node.start();
  const accepted = await client.client.submit({ requestKey: "completed-cancel", agent: agentRef, input: null, config: null });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [accepted.runID])[0], "Run completed");
  await worker.close();
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    const release = setWholeJsonLimitForTest(131_072);
    try { return commit.call(this, batch); } finally { release(); }
  });
  const request = { requestKey: "after-complete", runID: accepted.runID, reason: "stop" };
  const result = await client.client.requestCancel(request);
  assert.deepEqual(result.outcome, { kind: "succeeded", value });
  assert.equal(result.cancelRequested, false);
  const command = f.observer.query("SELECT result_json FROM commands WHERE request_key=?", [request.requestKey])[0]!;
  const history = f.observer.query("SELECT result_json FROM history WHERE type='cancel.request' AND subject_id=?", [accepted.runID])[0]!;
  assert.ok(Buffer.byteLength(command.result_json as string) < 4000); assert.equal(history.result_json, command.result_json);
  assert.deepEqual((await client.client.getCommand({ requestKey: request.requestKey }))!.result, result);
  assert.deepEqual(await client.client.requestCancel(request), result);
  await f.restart();
  const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual((await reopened.client.getCommand({ requestKey: request.requestKey }))!.result, result);
  assert.deepEqual(await reopened.client.requestCancel(request), result);
});
