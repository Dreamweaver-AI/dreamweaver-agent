import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness, HarnessError, type CapacityContext } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 cancellation plus legal late observation remains queryable", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-late-cancel-")), databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.requestCancel");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 8000, maxValueBytes: 4096 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), db = new DatabaseSync(databasePath);
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite")), effects = await startEffectServer(provider);
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  let release!: () => void, context: CapacityContext<unknown> | undefined, executeCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(async () => { release(); await worker.close(); await client.close(); observer.close(); db.close(); await service.close(); await effects.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }; } });
  const value = "界".repeat(600);
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, ctx) {
    executeCalls++; context = ctx;
    const response = await fetch(`${effects.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: ctx.actionID, value: "effect", writer: { attemptID: ctx.attemptID, epoch: ctx.attemptNumber, pid: process.pid } }) });
    assert.equal(response.status, 200); await gate;
    return { payload: { kind: "succeeded", value }, evidence: { receipt: provider.records().effects[0]!.id }, measurements: [] };
  } }, { create() { return {}; } });
  await node.start(); const run = await client.client.submit({ requestKey: "late-size-run", agent: agentRef, input: null, config: null });
  await eventually(() => !!context && provider.records().effects.length === 1, "external effect before cancellation");
  const actionID = context!.actionID, attemptID = context!.attemptID;
  db.exec("CREATE TRIGGER t20_hold_cancel BEFORE UPDATE OF snapshot_json ON actions WHEN json_extract(NEW.snapshot_json,'$.outcome.kind')='cancelled' BEGIN SELECT RAISE(ABORT,'hold cleanup'); END");
  const request = { requestKey: "late-size-cancel", runID: run.runID, reason: "界".repeat(1000) };
  await client.client.requestCancel(request); release();
  const observed = await eventually(() => { const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.latestObservation?.source === "execute" ? view : false; }, "late report observation before cleanup");
  assert.equal(observed.latestObservation.result.value, value); assert.equal(observed.latestObservation.acceptedAsOutcome, false);
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=? AND attempt_id=?", [actionID, attemptID])[0]!.n, 1);
  db.exec("DROP TRIGGER t20_hold_cancel");
  const settled = await eventually(() => { const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome?.kind === "cancelled" ? view : false; }, "cleanup preserves cancellation and late observation");
  assert.equal(settled.outcome.reason, request.reason); assert.equal(settled.latestObservation.result.value, value);
  let responseError: unknown; try { await client.client.getAction({ actionID }); } catch (error) { responseError = error; }
  const report = JSON.parse(observer.query("SELECT report_json FROM action_reports WHERE action_id=? AND attempt_id=?", [actionID, attemptID])[0]!.report_json as string);
  t.diagnostic(JSON.stringify({ requestKey: request.requestKey, runID: run.runID, actionID, attemptID, reportBytes: Buffer.byteLength(JSON.stringify(report.value), "utf8"),
    actionViewBytes: Buffer.byteLength(JSON.stringify(settled), "utf8"), maxValueBytes: 4096, maxResponseBytes: 8000,
    response: responseError instanceof HarnessError ? responseError.info : "success", resultRetained: settled.latestObservation.result.value === value, provider: provider.records() }));
  assert.equal(responseError, undefined, "a legal late observation and the committed cancellation must both remain queryable");
  assert.equal(executeCalls, 1); assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1);
});
