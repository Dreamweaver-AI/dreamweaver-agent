import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityContext } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const scenario of [
  { name: "response projection", oldValue: 200_000_000, oldResponse: 8000 },
  { name: "node transport projection", oldValue: 80_000_000, oldResponse: 20_000_000 },
]) test(`T20 ${scenario.name} does not reject a small in-flight record on lower-limit restart`, { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-predictive-floor-")), databasePath = join(directory, "coordinator.sqlite");
  const entries = nodeCredentials(); entries[0]!.grant.operations.push("client.getAction");
  const authentication = new StaticAuthentication(entries);
  let service = await startCoordinator({ databasePath, authentication, limits: { maxPayloadBytes: 4096, maxValueBytes: scenario.oldValue, maxResponseBytes: scenario.oldResponse } });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let release!: () => void, original: CapacityContext<unknown> | undefined, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": incoming.headers["content-type"]!, authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    const result = Buffer.from(await response.arrayBuffer());
    const headers = Object.fromEntries([...response.headers.entries()].filter(([name]) => name !== "connection" && name !== "transfer-encoding"));
    outgoing.writeHead(response.status, headers); outgoing.end(result);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { release(); await worker.close({ timeoutMs: 100 }); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; original = context; const effect = provider.apply(context.actionID, "performed"); await gate;
    return { payload: { kind: "failed", error: { code: "EXPECTED", message: "small", details: null } }, evidence: { receipt: effect.id }, measurements: [{ name: "effect_count", value: 1, unit: null }] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start();
  const run = await client.client.submit({ requestKey: `predictive-${scenario.name}`, agent: agentRef, input: null, config: null });
  await eventually(() => original, "original dispatched Attempt"); assert(original);
  const actionID = original.actionID, attemptID = original.attemptID;
  const before = observer.query("SELECT s.report_value_limit,a.snapshot_json FROM action_attempt_state s JOIN actions a ON a.id=s.action_id WHERE s.attempt_id=?", [attemptID])[0]!;
  assert.equal(before.report_value_limit, scenario.oldValue); assert(Buffer.byteLength(before.snapshot_json as string) < 2000);
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [actionID])[0]!.n, 0);
  assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1);
  await service.close();
  try { service = await startCoordinator({ databasePath, authentication, limits: { maxPayloadBytes: 4096, maxValueBytes: 128, maxResponseBytes: 1024 } }); }
  catch (error) {
    t.diagnostic(JSON.stringify({ scenario: scenario.name, runID: run.runID, actionID, attemptID, oldValue: scenario.oldValue, oldResponse: scenario.oldResponse,
      actualActionBytes: Buffer.byteLength(before.snapshot_json as string), nodeStringCeiling: constants.MAX_STRING_LENGTH, failure: (error as { info?: unknown }).info }));
    throw error;
  }
  release();
  const report = await eventually(() => observer.query("SELECT id,attempt_id,report_json FROM action_reports WHERE action_id=?", [actionID])[0] ?? false, "original report after restart");
  assert.equal(report.attempt_id, attemptID);
  const recorded = JSON.parse(report.report_json as string);
  assert.equal(recorded.kind, "report"); assert.equal(recorded.value.payload.error.message, "small");
  assert.equal(recorded.value.evidence.receipt, provider.records().effects[0]!.id);
  const observation = await eventually(() => observer.query("SELECT snapshot_json FROM action_observations WHERE id=?", [report.id as string])[0] ?? false, "original observation after restart");
  assert.deepEqual(JSON.parse(observation.snapshot_json as string).reported, recorded.value);
  const reader = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  try {
    const info = await reader.getInfo(), action = await reader.client.getAction({ actionID });
    assert(info.maxResponseBytes >= scenario.oldResponse, "previously published response budget must remain available");
    assert.equal(info.maxValueBytes, 128); assert.equal(action.id, actionID); assert.equal(action.latestObservation?.attemptID, attemptID);
    assert.deepEqual(action.latestObservation?.reported, recorded.value);
    assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1);
    t.diagnostic(JSON.stringify({ scenario: scenario.name, runID: run.runID, actionID, attemptID, reportID: report.id, oldValue: scenario.oldValue,
      oldResponse: scenario.oldResponse, publishedResponse: info.maxResponseBytes, actualActionBytes: Buffer.byteLength(before.snapshot_json as string), effects: provider.records().effects.map(effect => effect.id) }));
  } finally { await reader.close(); }
});

test("T20 a representable response budget does not fail startup on a larger node transport estimate", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-node-estimate-")), databasePath = join(directory, "coordinator.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const requestedResponse = Math.floor(constants.MAX_STRING_LENGTH / 4) + 1;
  assert(requestedResponse < constants.MAX_STRING_LENGTH);
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    limits: { maxPayloadBytes: 4096, maxValueBytes: 128, maxResponseBytes: requestedResponse } });
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  try { assert.equal((await session.getInfo()).maxResponseBytes, requestedResponse); }
  finally { await session.close(); await service.close(); }
});
