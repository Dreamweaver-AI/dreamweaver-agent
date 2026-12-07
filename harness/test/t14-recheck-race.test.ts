import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const boundary of ["queued", "running", "report_pending"] as const) test(`T14 cancellation cleanup preserves ${boundary} recheck work`, { timeout: 20_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel");
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.recheckAction", "client.getAction"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: capacityRef.id }, { kind: "agent", id: agentRef.id }] } });
  f.auth.replace(credentials);
  const dir = mkdtempSync(join(tmpdir(), "t14-recheck-provider-"));
  const provider = new ExternalEffectStore(join(dir, "effects.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(dir, { recursive: true, force: true }); });
  let holdCleanup = true, holdReport = boundary === "report_pending", failures = 0, reportFailures = 0, calls = 0, reconcileCalls = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (holdCleanup && batch.kind === "cancel.action_cleanup") { failures++; throw harnessError("REVISION_CONFLICT", "hold cancellation cleanup"); }
    if (holdReport && batch.kind === "report.preparation_created") { reportFailures++; throw harnessError("REVISION_CONFLICT", "hold recheck report processing"); }
    return commit.call(this, batch);
  });
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    calls++;
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    throw new Error("provider response lost");
  }, async reconcile() {
    reconcileCalls++; await gate;
    const records = await (await fetch(`${server.url}/records`)).json() as { effects: { id: string }[] };
    return { payload: { kind: "settled", result: { kind: "succeeded", value: "verified" } }, evidence: { receipt: records.effects[0]!.id }, measurements: [] };
  } };
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const oldNode = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  oldNode.registerCapacity(definition, { create() { return {}; } });
  oldNode.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "effect", config: null }], wait: { all: ["effect"] } };
  } });
  try {
    await oldNode.start();
    const run = await client.client.submit({ requestKey: `cancel-recheck-${boundary}`, agent: agentRef, input: null, config: null });
    const action = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [run.runID])[0]; const value = row && JSON.parse(row.snapshot_json as string); return value?.blocked?.code === "RECONCILIATION_REQUIRED" ? value : false; }, "unknown external effect");
    assert.equal(provider.records().requests.length, 1);
    await oldNode.stop({ mode: "interrupt", timeoutMs: 500 });
    await client.client.requestCancel({ requestKey: `cancel-${boundary}`, runID: run.runID, reason: "stop" });
    await eventually(() => failures > 0, "cleanup blocked before action settlement");
    const projected = await admin.client.getAction({ actionID: action.id });
    assert.equal(projected.cancelRequested, true); assert.equal(projected.outcome, null);
    const receipt = await admin.admin.recheckAction({ requestKey: `recheck-${boundary}`, actionID: action.id, expectedRevision: projected.revision, reason: "verify independent receipt" });
    assert.equal(receipt.recheckRequested, true);
    let replacement: ReturnType<typeof worker.createNode> | undefined;
    const startReplacement = async () => {
      const session = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
      replacement = session.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
      replacement.registerCapacity(definition, { create() { return {}; } }); await replacement.start();
    };
    if (boundary !== "queued") {
      await startReplacement();
      await eventually(() => reconcileCalls === 1, "only-recheck attempt in flight");
      if (boundary === "report_pending") {
        release();
        await eventually(() => reportFailures > 0, "recheck report waits for processing");
      }
    }
    holdCleanup = false;
    const cancelled = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]; const value = row && JSON.parse(row.snapshot_json as string); return value?.outcome?.kind === "cancelled" ? value : false; }, "business cancellation settles");
    assert.equal(cancelled.outcome.reason, "stop");
    const stage = f.observer.query("SELECT stage FROM work_items WHERE kind='action' AND subject_id=?", [action.id])[0]!.stage;
    assert.equal(stage, boundary === "queued" ? "recheck" : boundary);
    assert.equal(cancelled.recheckRequested, boundary === "queued");
    if (boundary === "queued") await startReplacement();
    await eventually(() => reconcileCalls === 1, "recheck starts");
    holdReport = false; release();
    const observed = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]; const value = row && JSON.parse(row.snapshot_json as string); return value?.latestObservation?.source === "reconcile" ? value : false; }, "authorized recheck observation");
    assert.deepEqual(observed.outcome, cancelled.outcome); assert.equal(observed.settledAt, cancelled.settledAt);
    assert.equal(observed.latestObservation.acceptedAsOutcome, false); assert.equal(observed.latestAttempt.mode, "recheck-only");
    assert.equal(observed.recheckRequested, false);
    // The sole execute callback has ended with an immutable final report;
    // this authorized settled recheck covers its effect without a conflict.
    assert.equal(observed.blocked, null);
    assert.equal(observed.latestObservation.evidence.receipt, provider.records().effects[0]!.id);
    assert.equal(calls, 1); assert.equal(provider.records().requests.length, 1);
  } finally { holdCleanup = false; holdReport = false; release(); }
});
