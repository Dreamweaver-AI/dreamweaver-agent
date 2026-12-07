import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 an in-flight legal report and original cancellation remain queryable after lowering limits", { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-inflight-capacity-"));
  const databasePath = join(directory, "coordinator.sqlite"), credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getAction", "client.getHistory", "client.requestCancel");
  const authentication = new StaticAuthentication(credentials);
  const nodeOptions = { sessionTTLms: 10000, assignmentTTLms: 5000, heartbeatMs: 200, pollMs: 5 };
  let service = await startCoordinator({ databasePath, authentication, limits: { maxPayloadBytes: 4096, maxResponseBytes: 8000, maxValueBytes: 5000 }, node: nodeOptions });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let release!: () => void, captured: { actionID: string; attemptID: string; body: string } | undefined;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction" && !captured) { captured = { actionID: request.params.actionID, attemptID: request.params.attemptID, body: body.toString() }; await barrier; }
    const upstream = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    const text = await upstream.text();
    outgoing.writeHead(upstream.status, { "content-type": "application/json", ...(upstream.headers.has("harness-max-response-bytes") ? { "harness-max-response-bytes": upstream.headers.get("harness-max-response-bytes")! } : {}), ...(upstream.headers.has("harness-node-capability") ? { "harness-node-capability": upstream.headers.get("harness-node-capability")! } : {}) });
    outgoing.end(text);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { release(); await worker.close(); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let calls = 0, report!: { payload: { kind: "failed"; error: { code: string; message: string; details: null } }; evidence: { receipt: string }; measurements: { name: string; value: number; unit: null }[] };
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; const effect = provider.apply(context.actionID, "performed");
    report = { payload: { kind: "failed", error: { code: "EXPECTED", message: "m".repeat(3400), details: null } },
      evidence: { receipt: effect.id }, measurements: [{ name: "effect_count", value: 1, unit: null }] };
    return report;
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start();
  const run = await client.client.submit({ requestKey: "inflight-capacity-run", agent: agentRef, input: null, config: null });
  await eventually(() => captured, "original report before delivery"); assert(captured);
  const { actionID, attemptID } = captured;
  const attempt = observer.query("SELECT report_value_limit FROM action_attempt_state WHERE attempt_id=?", [attemptID])[0];
  assert.equal(attempt!.report_value_limit, 5000);
  assert.equal(observer.query("SELECT COUNT(*) AS n FROM action_reports WHERE action_id=?", [actionID])[0]!.n, 0);
  const reason = "界".repeat(1000);
  await client.client.requestCancel({ requestKey: "inflight-capacity-cancel", runID: run.runID, reason });
  await eventually(() => { const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "original cancellation cleanup");
  await service.close();
  service = await startCoordinator({ databasePath, authentication, limits: { maxPayloadBytes: 4096, maxResponseBytes: 1024, maxValueBytes: 128 }, node: nodeOptions });
  release();
  const stored = await eventually(() => observer.query("SELECT id,attempt_id,report_json FROM action_reports WHERE action_id=?", [actionID])[0] ?? false, "original late report after restart");
  assert.equal(stored.attempt_id, attemptID); assert.deepEqual(JSON.parse(stored.report_json as string), { kind: "report", value: report });
  const observed = await eventually(() => observer.query("SELECT id,snapshot_json FROM action_observations WHERE source_id=?", [stored.id as string])[0] ?? false, "late observation after restart");
  const observation = JSON.parse(observed.snapshot_json as string);
  assert.equal(observed.id, stored.id); assert.equal(observation.attemptID, attemptID); assert.deepEqual(observation.reported, report);
  assert.deepEqual(observation.measurements, report.measurements); assert.equal(observation.acceptedAsOutcome, false); assert.equal(observation.validationError, null);
  const metrics = observer.query("SELECT sample_json FROM action_measurements WHERE observation_id=? ORDER BY ordinal", [stored.id as string]);
  assert.deepEqual(metrics.map(item => JSON.parse(item.sample_json as string)), report.measurements);
  const reader = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  try {
    const view = await reader.client.getAction({ actionID }), info = await reader.getInfo();
    assert.equal(view.outcome?.kind, "cancelled"); assert.equal(view.outcome?.reason, reason); assert.deepEqual(view.latestObservation?.reported, report);
    assert.equal(view.latestObservation?.attemptID, attemptID);
    assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1);
    t.diagnostic(JSON.stringify({ requestKey: "inflight-capacity-run", runID: run.runID, actionID, attemptID, reportID: stored.id,
      oldV: 5000, newV: info.maxValueBytes, oldB: 8000, newB: info.maxResponseBytes, reportBytes: Buffer.byteLength(JSON.stringify(report)),
      viewBytes: Buffer.byteLength(JSON.stringify(view)), executeCalls: calls, effects: provider.records().effects.map(effect => effect.id) }));
  } finally { await reader.close(); }
});
