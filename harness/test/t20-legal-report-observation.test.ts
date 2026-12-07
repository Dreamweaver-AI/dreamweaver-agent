import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 a legal report retains its complete observation and metrics when the original response budget is small", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-legal-report-"));
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getAction", "client.getHistory");
  const databasePath = join(directory, "coordinator.sqlite");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let report!: { payload: { kind: "failed"; error: { code: string; message: string; details: null } }; evidence: { receiptID: string }; measurements: { name: string; value: number; unit: null }[] };
  let calls = 0;
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++;
    const effect = provider.apply(context.actionID, "performed");
    report = { payload: { kind: "failed", error: { code: "EXPECTED", message: "m".repeat(900), details: null } },
      evidence: { receiptID: effect.id }, measurements: [{ name: "effect_count", value: 1, unit: null }] };
    return report;
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "i".repeat(200), config: null }], wait: { all: ["one"] } }; } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "legal-report-observation", agent: agentRef, input: null, config: null });
  const row = await eventually(() => {
    const candidate = observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0];
    return candidate && JSON.parse(candidate.snapshot_json as string).latestObservation ? candidate : false;
  }, "report observation");
  const actionID = row.id as string;
  const stored = observer.query("SELECT id,attempt_id,report_json FROM action_reports WHERE action_id=?", [actionID]);
  assert.equal(stored.length, 1);
  const original = JSON.parse(stored[0]!.report_json as string);
  t.diagnostic(JSON.stringify({ runID: receipt.runID, actionID, attemptID: stored[0]!.attempt_id, reportID: stored[0]!.id,
    reportBytes: Buffer.byteLength(JSON.stringify(report)), publishedMaxResponseBytes: (await client.getInfo()).maxResponseBytes,
    storedKind: original.kind, providerCalls: calls }));
  assert.deepEqual(original, { kind: "report", value: report });
  const view = await client.client.getAction({ actionID });
  assert.deepEqual(view.latestObservation?.reported, report);
  assert.deepEqual(view.latestObservation?.measurements, report.measurements);
  assert.equal(view.latestObservation?.attemptID, stored[0]!.attempt_id);
  assert.equal(view.latestObservation?.validationError, null);
  assert.equal(view.outcome?.kind, "failed");
  assert.equal(calls, 1);
  assert.equal(provider.records().effects.length, 1);
  assert.equal(provider.records().requests.length, 1);
  let cursor: string | undefined, observed: Awaited<ReturnType<typeof client.client.getHistory>>["items"][number] | undefined;
  do {
    const history = await client.client.getHistory({ subject: { kind: "action", actionID }, ...(cursor ? { cursor } : {}) });
    observed ??= history.items.find(item => item.type === "action.observed");
    cursor = history.nextCursor ?? undefined;
  } while (cursor);
  assert(observed);
  assert.equal(observed.attemptID, stored[0]!.attempt_id);
  assert.deepEqual((observed.data as { observation: { measurements: unknown } }).observation.measurements, report.measurements);
});
