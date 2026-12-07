import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { canonicalJson } from "../src/contract/index.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 a legal large report retains its complete observation and replays the original source", { timeout: 15_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-report-view-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let reportEnvelope: any;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction") reportEnvelope ??= request;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let calls = 0;
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; const receipt = provider.apply(context.actionID, "performed");
    return { payload: { kind: "failed", error: { code: "EXPECTED", message: "m".repeat(900), details: null } },
      evidence: { receiptID: receipt.id }, measurements: [{ name: "effect_count", value: 1, unit: null }] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null },
      actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "i".repeat(200), config: null }], wait: { all: ["one"] } };
  } });
  try {
    assert.equal((await client.getInfo()).maxResponseBytes, 2500);
    await node.start();
    const receipt = await client.client.submit({ requestKey: "report-view-repro", agent: agentRef, input: null, config: null });
    const row = await eventually(() => {
      const candidate = observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0];
      return candidate && JSON.parse(candidate.snapshot_json as string).latestObservation ? candidate : false;
    }, "complete report observation");
    const action = JSON.parse(row.snapshot_json as string);
    const viewBytes = Buffer.byteLength(row.snapshot_json as string);
    assert(viewBytes > 2500); assert.equal(calls, 1); assert.equal(action.executionCount, 1);
    assert.equal(action.outcome?.kind, "failed"); assert.equal(action.outcome.error.code, "EXPECTED");
    const view = await client.client.getAction({ actionID: row.id as string });
    assert.equal(view.latestObservation?.acceptedAsOutcome, true);
    assert.equal(view.latestObservation?.validationError, null);
    assert.deepEqual(view.latestObservation?.measurements, [{ name: "effect_count", value: 1, unit: null }]);
    const legacy = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "legacy-report-view", binding: client.binding, method: "client.getAction", params: { actionID: row.id } }) });
    const legacyBody = await legacy.json() as { ok: boolean; error: { code: string; disposition: string } };
    assert.equal(legacyBody.ok, false); assert.equal(legacyBody.error.code, "LIMIT_EXCEEDED"); assert.equal(legacyBody.error.disposition, "rejected");
    const reports = observer.query("SELECT id,attempt_id,report_json FROM action_reports WHERE action_id=?", [row.id as string]);
    const observations = observer.query("SELECT id FROM action_observations WHERE action_id=?", [row.id as string]);
    assert.equal(reports.length, 1); assert.equal(observations.length, 1); assert.equal(provider.records().requests.length, 1);
    assert.deepEqual(JSON.parse(reports[0]!.report_json as string), reportEnvelope.params.report);
    assert.deepEqual(view.latestObservation?.reported, reportEnvelope.params.report.value);
    const found = [];
    let cursor: string | undefined;
    do {
      const history = await client.client.getHistory({ subject: { kind: "action", actionID: row.id as string }, ...(cursor ? { cursor } : {}) });
      found.push(...history.items); cursor = history.nextCursor ?? undefined;
    } while (cursor);
    assert(found.some(item => item.type === "action.observed" && item.attemptID === reports[0]!.attempt_id));
    assert(reportEnvelope);
    const receiptHistory = observer.query("SELECT request_json FROM history WHERE type='action.report_received' AND subject_id=? AND operation_id IS NOT NULL", [row.id as string])[0]!;
    const reportDigest = createHash("sha256").update(canonicalJson(reportEnvelope.params.report)).digest("hex");
    assert.deepEqual(JSON.parse(receiptHistory.request_json as string).report, reportEnvelope.params.report);
    const replay = await fetch(`${service.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify({ ...reportEnvelope, requestID: randomUUID() }) });
    assert.equal((await replay.json() as { ok: boolean }).ok, true);
    const altered = structuredClone(reportEnvelope); altered.params.report.value.payload.error.message = "different";
    const conflict = await fetch(`${service.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify({ ...altered, requestID: randomUUID() }) });
    const conflictBody = await conflict.json() as { ok: boolean; error: { code: string } };
    assert.equal(conflictBody.ok, false); assert.equal(conflictBody.error.code, "REQUEST_CONFLICT");
    assert.equal(observer.query("SELECT id FROM action_reports WHERE action_id=?", [row.id as string]).length, 1);
    assert.equal(observer.query("SELECT id FROM action_observations WHERE action_id=?", [row.id as string]).length, 1);
    assert.equal(provider.records().requests.length, 1);
    console.log("T20_REPORT_VIEW_GUARD", JSON.stringify({ runID: receipt.runID, actionID: row.id, attemptID: reports[0]!.attempt_id,
      reportID: reports[0]!.id, observationID: observations[0]!.id, viewBytes, reportBytes: Buffer.byteLength(reports[0]!.report_json as string),
      maxResponseBytes: 2500, maxValueBytes: 5000, executeCalls: calls, outcome: action.outcome.kind, reportDigest, provider: provider.records() }));
  } finally { await worker.close(); await client.close(); await new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }); observer.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});
