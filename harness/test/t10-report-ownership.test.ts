import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { createCancelService, createQueryAccess, BusinessLeaseService, ActionService } from "../src/execution/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";
import { batch, write } from "./fixtures/storage.js";

for (const mode of ["valid", "invalid", "rollback", "cancel-race", "epoch-race"] as const) test(`T10 ${mode} report losing its lease during validation preserves authority and effects`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.requestCancel"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-report-ownership-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite"));
  const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let release!: () => void, held = false, policyCalls = 0, executeCalls = 0, outputChecks = 0, failObservation = mode === "rollback", rollbackAttempts = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const originalCommit = SQLiteStore.prototype.commit;
  let raced = false, rejectedPause = false, replacementAttempt: string | null = null;
  if (mode === "rollback" || mode === "cancel-race" || mode === "epoch-race") t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (failObservation && input.kind === "report.observed") {
      rollbackAttempts++;
      return originalCommit.call(this, { ...input, writes: [...input.writes, write("UPDATE actions SET revision=revision+0 WHERE id=? AND revision=-1", [input.subjectID])] });
    }
    if (!raced && input.kind === "report.observed" && (mode === "cancel-race" || mode === "epoch-race")) {
      raced = true;
      const row = this.query("SELECT run_id FROM actions WHERE id=?", [input.subjectID])[0]!;
      if (mode === "cancel-race") {
        const cancellation = createCancelService(this, { clock: f.clock, authorizeRun: createQueryAccess(this).authorizeRun });
        cancellation.cancel({ requestKey: "cancel-before-report-pause", runID: row.run_id as string, reason: "cancel wins" }, credentials[0]!.grant);
      } else {
        // Internal recovery fixture: make a fresh, still-unsettled Attempt win
        // after the report processor has read the old owner, before its commit.
        originalCommit.call(this, batch("recovery-ready", [write("UPDATE work_items SET stage='running' WHERE kind='action' AND subject_id=? AND stage='report_pending'", [input.subjectID])]));
        const session = this.query("SELECT node_id,principal_id,incarnation FROM node_sessions WHERE node_id='node-b' AND state='online'")[0]!;
        const leases = new BusinessLeaseService(this, { clock: f.clock, ttlMs: 2000 });
        const claimed = leases.prepareClaim({ kind: "action", subjectID: input.subjectID, nodeID: session.node_id as string, workerPrincipalID: session.principal_id as string, incarnation: session.incarnation as string, claimRequestID: "replacement-owner" });
        assert(claimed.grant); replacementAttempt = claimed.grant.attemptID;
        const service = new ActionService(this, { clock: f.clock, maxValueBytes: 262144, maxPayloadBytes: 1048576, canDispatchRun: () => true });
        const prepared = service.prepareClaim(claimed.grant);
        originalCommit.call(this, { ...batch("replacement-attempt", [...claimed.writes, ...prepared.writes]), events: prepared.events, validBefore: claimed.validBefore });
      }
      try { return originalCommit.call(this, input); }
      catch (error) { rejectedPause = true; throw error; }
    }
    return originalCommit.call(this, input);
  });
  const policyRef = { id: "test.policy", version: "1" };
  const policy: HostPolicy = { ref: policyRef, async authorize(_request, context) {
    if (context.phase === "execution" && ++policyCalls === 2) { held = true; await gate; }
    return true;
  } };
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }] });
  const target = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  origin.registerPolicy(policy); target.registerPolicy(policy);
  target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() { outputChecks++; if (mode === "invalid") throw new Error("invalid output"); }, async execute(input, context) {
    executeCalls++;
    const response = await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    assert.equal(response.status, 200);
    return { payload: { kind: "succeeded", value: "done" }, evidence: { provider: "independent" }, measurements: [] };
  } }, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "effect", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    const submitted = await client.client.submit({ requestKey: `ownership-${mode}`, agent: agentRef, input: null, config: null });
    await eventually(() => held, "output policy held after report intake");
    const report = f.observer.query("SELECT r.* FROM action_reports r JOIN actions a ON a.id=r.action_id WHERE a.run_id=?", [submitted.runID])[0]!;
    assert(report.authority_json);
    const lease = f.observer.query("SELECT expires_at FROM business_leases WHERE kind='action' AND subject_id=?", [report.action_id as string])[0]!;
    f.clock.advance((lease.expires_at as number) - f.clock.now());
    release();
    if (mode === "rollback") {
      await eventually(() => rollbackAttempts > 0, "last write rejects observation transaction");
      const before = await client.client.getAction({ actionID: report.action_id as string });
      assert.equal(before.blocked, null); assert.equal(before.latestObservation, null); assert.equal(before.outcome, null);
      assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind='action' AND subject_id=?", [before.id])[0]!.stage, "report_pending");
      assert.equal(f.observer.query("SELECT state FROM report_processing WHERE report_id=?", [report.id as string])[0]!.state, "validation");
      failObservation = false;
    }
    await eventually(() => f.observer.query("SELECT state FROM report_processing WHERE report_id=?", [report.id as string])[0]?.state === "done", "report consumed once");
    const action = await client.client.getAction({ actionID: report.action_id as string });
    if (mode === "cancel-race") {
      await eventually(() => {
        const value = f.observer.query("SELECT outcome_json FROM actions WHERE id=?", [action.id])[0];
        return value?.outcome_json && JSON.parse(value.outcome_json as string).kind === "cancelled";
      }, "cancellation cleanup wins over administrative pause");
      const cancelled = await client.client.getAction({ actionID: action.id });
      assert.equal(cancelled.outcome?.kind, "cancelled"); assert.equal(cancelled.cancellation?.reason, "cancel wins");
      assert.equal(cancelled.blocked, null);
      assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind='action' AND subject_id=?", [action.id])[0]!.stage, "done");
    } else if (mode === "epoch-race") {
      assert.equal(action.blocked, null); assert.equal(action.outcome, null);
      assert.equal(action.latestAttempt?.id, replacementAttempt); assert.equal(action.latestAttempt?.finishedAt, null);
      assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind='action' AND subject_id=?", [action.id])[0]!.stage, "running");
    } else {
      assert.equal(action.blocked?.code, "RECONCILIATION_REQUIRED");
      assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind='action' AND subject_id=?", [action.id])[0]!.stage, "blocked");
      assert.equal(action.outcome, null);
    }
    assert.equal(rejectedPause, mode === "cancel-race" || mode === "epoch-race");
    assert.equal(action.executionCount, 1);
    assert.equal(action.latestObservation?.result?.kind, "succeeded");
    assert.equal(action.latestObservation?.validated, mode !== "invalid");
    assert.equal(action.latestObservation?.acceptedAsOutcome, false);
    const facts = f.observer.query("SELECT outcome_json FROM facts WHERE action_id=?", [action.id]);
    if (mode === "cancel-race") assert(facts.every(fact => JSON.parse(fact.outcome_json as string).kind === "cancelled"));
    else assert.equal(facts.length, 0);
    assert.equal(f.observer.query("SELECT id FROM action_observations WHERE action_id=?", [action.id]).length, 1);
    assert.equal((await client.client.getRun({ runID: submitted.runID })).wait?.winner, null);
    assert.equal(executeCalls, 1); assert.equal(outputChecks, 1);
    assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
  } finally { failObservation = false; release(); }
});
