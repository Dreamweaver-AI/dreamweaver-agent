import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const holdCleanup of [false, true]) test(`T20 a pending original report survives lower limits after restart ${holdCleanup ? "before" : "after"} cancellation cleanup`, { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-pending-restart-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getAction", "client.getHistory", "client.requestCancel");
  const authentication = new StaticAuthentication(credentials);
  let service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 8000, maxValueBytes: 4096 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const db = new DatabaseSync(databasePath);
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  let client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); db.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  // Hold observation publication while allowing the report receipt to commit.
  db.exec("CREATE TRIGGER t20_hold_observation BEFORE INSERT ON action_observations BEGIN SELECT RAISE(ABORT,'hold observation'); END");
  if (holdCleanup) db.exec("CREATE TRIGGER t20_hold_cleanup BEFORE UPDATE OF snapshot_json ON actions WHEN json_extract(NEW.snapshot_json,'$.outcome.kind')='cancelled' BEGIN SELECT RAISE(ABORT,'hold cleanup'); END");
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let calls = 0;
  let originalReport!: { payload: { kind: "failed"; error: { code: string; message: string; details: null } }; evidence: { receiptID: string }; measurements: { name: string; value: number; unit: null }[] };
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++;
    const effect = provider.apply(context.actionID, "performed");
    originalReport = { payload: { kind: "failed", error: { code: "EXPECTED", message: "界".repeat(600), details: null } },
      evidence: { receiptID: effect.id }, measurements: [{ name: "effect_count", value: 1, unit: null }] };
    return originalReport;
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "pending-report-run", agent: agentRef, input: null, config: null });
  const reportRow = await eventually(() => observer.query("SELECT id,action_id,attempt_id,report_json FROM action_reports")[0] || false, "durable pending report");
  assert.deepEqual(JSON.parse(reportRow.report_json as string), { kind: "report", value: originalReport });
  const actionID = reportRow.action_id as string, attemptID = reportRow.attempt_id as string;
  const reason = "界".repeat(1000);
  await client.client.requestCancel({ requestKey: "pending-report-cancel", runID: receipt.runID, reason });
  if (holdCleanup) {
    assert.equal(observer.query("SELECT COUNT(*) AS n FROM cancellation_barriers WHERE run_id=?", [receipt.runID])[0]!.n, 1);
    assert.equal(JSON.parse(observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]!.snapshot_json as string).outcome, null);
  } else {
    const cancelled = await eventually(() => {
      const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0];
      const view = row && JSON.parse(row.snapshot_json as string);
      return view?.outcome?.kind === "cancelled" ? view : false;
    }, "cancellation before report observation");
    assert.equal(cancelled.outcome.reason, reason);
  }
  assert.equal(observer.query("SELECT COUNT(*) AS n FROM action_observations WHERE action_id=?", [actionID])[0]!.n, 0);
  await worker.close(); await client.close(); await service.close();
  db.exec("DROP TRIGGER t20_hold_observation");
  if (holdCleanup) db.exec("DROP TRIGGER t20_hold_cleanup");
  service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 1024, maxValueBytes: 128 } });
  worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const stored = await eventually(() => observer.query("SELECT id,attempt_id,snapshot_json FROM action_observations WHERE action_id=?", [actionID])[0] || false, "original observation after restart");
  const snapshot = JSON.parse(stored.snapshot_json as string);
  t.diagnostic(JSON.stringify({ runID: receipt.runID, actionID, attemptID, reportID: reportRow.id, observationID: stored.id,
    originalReportBytes: Buffer.byteLength(JSON.stringify(originalReport)), publishedMaxResponseBytes: (await client.getInfo()).maxResponseBytes,
    persistedReportKind: JSON.parse(reportRow.report_json as string).kind, observedValidationError: snapshot.validationError, provider: provider.records() }));
  assert.equal(stored.id, reportRow.id);
  assert.equal(stored.attempt_id, attemptID);
  assert.deepEqual(snapshot.reported, originalReport);
  assert.deepEqual(snapshot.measurements, originalReport.measurements);
  assert.equal(snapshot.acceptedAsOutcome, false);
  assert.equal(snapshot.validationError, null);
  await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0];
    return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled";
  }, "cancellation cleanup after restart");
  const view = await client.client.getAction({ actionID });
  assert.equal(view.outcome?.kind, "cancelled");
  assert.equal(view.outcome?.reason, reason);
  assert.deepEqual(view.latestObservation?.reported, originalReport);
  assert.deepEqual(view.latestObservation?.measurements, originalReport.measurements);
  const metrics = observer.query("SELECT sample_json FROM action_measurements WHERE observation_id=? ORDER BY ordinal", [stored.id as string]);
  assert.deepEqual(metrics.map(row => JSON.parse(row.sample_json as string)), originalReport.measurements);
  let cursor: string | undefined, found: Awaited<ReturnType<typeof client.client.getHistory>>["items"][number] | undefined;
  do {
    const history = await client.client.getHistory({ subject: { kind: "action", actionID }, ...(cursor ? { cursor } : {}) });
    found ??= history.items.find(item => item.type === "action.observed" && item.attemptID === attemptID);
    cursor = history.nextCursor ?? undefined;
  } while (cursor);
  assert(found);
  const historyObservation = (found.data as { observation: { id: string; reported: unknown; measurements: unknown } }).observation;
  assert.equal(historyObservation.id, reportRow.id);
  assert.deepEqual(historyObservation.reported, originalReport);
  assert.deepEqual(historyObservation.measurements, originalReport.measurements);
  assert.equal(calls, 1);
  assert.equal(provider.records().effects.length, 1);
  assert.equal(provider.records().requests.length, 1);
});
