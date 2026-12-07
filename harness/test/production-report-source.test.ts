import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connect } from "../src/message/client.js";
import { createHarnessNode } from "../src/capacity/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("ordinary production report publishes one source and replays a lost response without execute", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory"); f.auth.replace(credentials);
  let dropped = false, reports = 0, executes = 0;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const parts: Buffer[] = []; for await (const part of incoming) parts.push(Buffer.from(part)); const body = Buffer.concat(parts);
    const request = JSON.parse(body.toString("utf8"));
    const headers: Record<string, string> = {}; for (const [key, value] of Object.entries(incoming.headers)) if (typeof value === "string" && !["host", "content-length"].includes(key)) headers[key] = value;
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers, body }), result = Buffer.from(await response.arrayBuffer());
    if (request.method === "reportAction" && request.params.report.kind === "report") { reports++; if (!dropped) { dropped = true; outgoing.destroy(); return; } }
    const reply: Record<string, string> = {}; for (const [key, value] of response.headers) if (!["transfer-encoding", "content-length"].includes(key)) reply[key] = value;
    outgoing.writeHead(response.status, { ...reply, "content-length": result.length }); outgoing.end(result);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); if (!address || typeof address === "string") throw new Error("No proxy address");
  t.after(async () => { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const worker = f.track(await connect({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }, createHarnessNode));
  let client = f.track(await connect({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }, createHarnessNode));
  const value = { text: "r".repeat(70000) }, evidence = { receipt: "provider-test-callback" };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput(result) { assert.deepEqual(result, value); }, async execute() { executes++; return { payload: { kind: "succeeded", value }, evidence, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(frame) {
    if (frame.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
    assert.deepEqual(frame.wake.facts[0]!.outcome, { kind: "succeeded", value }); return { kind: "complete", outcome: { kind: "succeeded", value: true }, remainingActions: "cancel" };
  } });
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) { const restore = setWholeJsonLimitForTest(32768); try { return commit.call(this, batch); } finally { restore(); } });
  await node.start(); const receipt = await client.client.submit({ requestKey: "production-report", agent: agentRef, input: null, config: null });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "production report completes original Run");
  await eventually(() => reports >= 2, "lost report response is replayed");
  const row = f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID])[0]!, actionID = row.id as string;
  assert.equal(executes, 1); assert.ok(dropped);
  assert.deepEqual((await client.client.getAction({ actionID })).outcome, { kind: "succeeded", value });
  const report = f.observer.query("SELECT report_json,report_value_id FROM action_reports WHERE action_id=?", [actionID])[0]!;
  assert.equal(report.report_json, "null"); assert.equal(typeof report.report_value_id, "string");
  assert.equal(f.observer.query("SELECT id FROM value_manifests WHERE id LIKE 'node-report:%'").length, 1);
  assert.equal(f.observer.query("SELECT value_id FROM command_value_staging").length, 0);
  await worker.close(); await f.restart({ maxValueBytes: 128 }); client = f.track(await connect({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }, createHarnessNode));
  assert.equal((await client.getInfo()).maxValueBytes, 128);
  assert.deepEqual((await client.client.getAction({ actionID })).outcome, { kind: "succeeded", value });
  assert.deepEqual((await client.client.getAction({ actionID })).latestObservation?.evidence, evidence);
  const history = await client.client.getHistory({ subject: { kind: "action", actionID } });
  assert.deepEqual((history.items.find(event => event.type === "action.observed")!.data as any).observation.result, { kind: "succeeded", value });
  assert.equal(executes, 1);
});
