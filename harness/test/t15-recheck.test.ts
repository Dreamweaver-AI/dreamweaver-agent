import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { NODE_PROTOCOL_CAPABILITY, NODE_PROTOCOL_HEADER } from "../src/message/node-protocol-version.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture, rejects } from "./fixtures/node.js";

for (const scenario of ["settle", "revoke", "unsupported", "business-revoke", "diagnostic"] as const) test(`T15 recheck admission and current authority: ${scenario}`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials();
  const adminGrant = { principalID: "admin", roles: ["admin" as const], operations: ["admin.recheckAction" as const, "client.getAction" as const, "client.getCommand" as const], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity" as const, id: "test.echo" }, { kind: "agent" as const, id: "test.agent" }] };
  credentials.push({ token: "admin-token", grant: adminGrant });
  if (scenario === "revoke") credentials.push({ token: "other-worker-token", grant: { ...credentials.find(entry => entry.token === "worker-token")!.grant, principalID: "other-worker" } });
  f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-recheck-provider-"));
  const provider = new ExternalEffectStore(join(directory, "effect.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let release!: () => void, reconciles = 0, failedDependency = false;
  const nodeErrors: string[] = [];
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError: error => nodeErrors.push(`${error.code}:${error.message}`) });
  const capacity: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "one", value: "performed" }) });
    throw new Error("lost provider response");
  }, ...(scenario === "unsupported" ? {} : { async reconcile() {
    reconciles++; await barrier;
    const data = await (await fetch(`${server.url}/records`)).json() as { effects: { id: string }[] };
    return { payload: { kind: "settled" as const, result: { kind: "failed" as const, error: { code: "PROVIDER_CONFIRMED", message: "independent receipt checked", details: null } } }, evidence: { receipt: data.effects[0]!.id }, measurements: [] };
  } }) };
  node.registerCapacity(capacity, { create(context) { if (scenario === "diagnostic" && context.phase === "reconcile" && !failedDependency) { failedDependency = true; throw new Error("temporary dependency outage"); } return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.continuation.entry !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  try {
    await node.start();
    const run = await client.client.submit({ requestKey: `recheck-submit-${scenario}`, agent: agentRef, input: null, config: null });
    const row = await eventually(() => { const r = f.observer.query("SELECT * FROM actions WHERE run_id=?", [run.runID])[0]; if (!r) return false; const view = JSON.parse(r.snapshot_json as string); return view.blocked ? r : false; }, "unknown Capacity effect");
    let action = await admin.client.getAction({ actionID: row.id as string });
    assert.equal(action.blocked?.code, "RECONCILIATION_REQUIRED");
    assert.equal(provider.records().requests.length, 1);
    const request = { requestKey: "recheck", actionID: action.id, expectedRevision: action.revision, reason: "inspect provider receipt" };
    if (scenario === "unsupported") {
      await assert.rejects(admin.admin.recheckAction(request), rejects("RECONCILIATION_REQUIRED"));
      await assert.rejects(admin.admin.recheckAction(request), rejects("RECONCILIATION_REQUIRED"));
      assert.equal(provider.records().requests.length, 1); return;
    }
    if (scenario === "business-revoke") await node.stop({ mode: "interrupt", timeoutMs: 500 });
    const queued = await admin.admin.recheckAction(request);
    assert.equal(queued.recheckRequested, true);
    if (scenario === "diagnostic") {
      const paused = await eventually(() => { const r = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]; const current = r && JSON.parse(r.snapshot_json as string); return current?.latestAttempt?.mode === "recheck-only" && current.latestAttempt.finishedAt !== null && current.blocked?.code === "STATE_CONFLICT" && current; }, "failed dependency pauses and finishes recheck");
      const lease = f.observer.query("SELECT released FROM business_leases WHERE kind='action' AND subject_id=?", [action.id])[0]!;
      assert.equal(lease.released, 1);
      const next = await admin.admin.recheckAction({ ...request, requestKey: "recheck-after-diagnostic", expectedRevision: paused.revision });
      assert.equal(next.recheckRequested, true);
    }
    if (scenario === "business-revoke") {
      f.auth.replace(credentials.map(entry => entry.token === "alice-token" ? { ...entry, grant: { ...entry.grant, operations: ["client.getRun"] } } : entry));
      const replacementSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
      const replacement = replacementSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
      replacement.registerCapacity(capacity, { create() { return {}; } }); await replacement.start();
      await eventually(() => f.observer.query("SELECT id FROM history WHERE type='validation.claimed' AND subject_id='node-b'")[0], "claim while business permission is revoked");
      const paused = await admin.client.getAction({ actionID: action.id });
      assert.equal(paused.recheckRequested, true); assert.equal(paused.blocked?.code, "RECONCILIATION_REQUIRED");
      assert.equal(reconciles, 0); assert.equal(provider.records().requests.length, 1);
      f.auth.replace(credentials);
    }
    await eventually(() => reconciles === 1, "explicit reconcile started");
    assert.deepEqual(await admin.admin.recheckAction(request), queued);
    action = await admin.client.getAction({ actionID: action.id });
    assert.equal(action.recheckRequested, false); assert.equal(action.latestAttempt?.mode, "recheck-only");
    await assert.rejects(admin.admin.recheckAction({ ...request, requestKey: "second", expectedRevision: action.revision }), rejects("STATE_CONFLICT"));
    if (scenario === "revoke") {
      f.auth.replace(credentials.map(entry => entry.token === "admin-token" ? { ...entry, grant: { ...adminGrant, managedPrincipalIDs: [] } } : entry));
      await assert.rejects(admin.admin.recheckAction(request), rejects("FORBIDDEN"));
    }
    release();
    await eventually(() => { const r = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]; const current = r && JSON.parse(r.snapshot_json as string); return current?.latestObservation?.source === "reconcile" && current; }, "recheck report observed")
      .catch(error => { t.diagnostic(JSON.stringify({ scenario, nodeErrors, reconciles,
        work: f.observer.query("SELECT kind,subject_id,stage FROM work_items"),
        action: f.observer.query("SELECT * FROM actions WHERE id=?", [action.id]),
        reports: f.observer.query("SELECT * FROM action_reports WHERE action_id=?", [action.id]),
        processing: f.observer.query("SELECT p.* FROM report_processing p JOIN action_reports r ON r.id=p.report_id WHERE r.action_id=?", [action.id]),
        history: f.observer.query("SELECT sequence,type,request_json,data_json FROM history WHERE subject_id=? ORDER BY sequence DESC LIMIT 8", [action.id]) })); throw error; });
    const persisted = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]!.snapshot_json as string);
    assert.equal(persisted.recheckRequested, false);
    assert.equal(persisted.latestObservation.acceptedAsOutcome, scenario === "settle" || scenario === "business-revoke" || scenario === "diagnostic");
    if (scenario === "settle" || scenario === "business-revoke" || scenario === "diagnostic") assert.equal(persisted.outcome?.kind, "failed");
    else assert.equal(persisted.outcome, null);
    if (scenario === "revoke") {
      const observed = f.observer.query("SELECT attempt_id,authority_json,report_json FROM action_reports WHERE action_id=? AND phase='reconcile'", [action.id]);
      assert.equal(observed.length, 1); assert.equal(observed[0]!.attempt_id, action.latestAttempt!.id);
      assert.equal(observed[0]!.authority_json, null, "revoked management authority can only preserve the original report as an observation");
      assert.equal(f.observer.query("SELECT count(*) n FROM facts WHERE action_id=?", [action.id])[0]!.n, 0);
      const source = f.observer.query("SELECT * FROM business_leases WHERE kind='action' AND subject_id=?", [action.id])[0]!;
      const grant = { kind: "action", subjectID: action.id, nodeID: source.node_id, workerPrincipalID: source.worker_principal_id, incarnation: source.incarnation,
        epoch: source.epoch, expiresAt: source.expires_at, attemptID: source.attempt_id, attemptNumber: source.attempt_number };
      const denied = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer other-worker-token", [NODE_PROTOCOL_HEADER]: NODE_PROTOCOL_CAPABILITY },
        body: JSON.stringify({ protocolVersion: "harness/1", requestID: "another-worker-cannot-report", binding: { domainID: worker.binding.domainID, principalID: "other-worker" }, method: "reportAction",
          params: { nodeID: grant.nodeID, incarnation: grant.incarnation, grant, actionID: action.id, attemptID: grant.attemptID, assignmentID: grant.attemptID, phase: "reconcile", report: JSON.parse(observed[0]!.report_json as string) } }) });
      const deniedBody = await denied.json() as { ok: boolean; error?: { code: string } };
      assert.equal(deniedBody.ok, false); assert.equal(deniedBody.error?.code, "FORBIDDEN");
      assert.equal(f.observer.query("SELECT count(*) n FROM action_reports WHERE action_id=?", [action.id])[0]!.n, 2);
    }
    assert.equal(provider.records().requests.length, 1);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM history WHERE type='attempt.execute_dispatched' AND subject_id=?", [action.id])[0]!.n, 1);
  } finally { release(); }
});

test("T15 authorized recheck after cancellation observes provider success without replacing terminal outcome", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 5000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel");
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.recheckAction", "client.getAction"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: "test.echo" }, { kind: "agent", id: "test.agent" }] } });
  f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-cancel-provider-"));
  const provider = new ExternalEffectStore(join(directory, "effect.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let release!: () => void, reconciles = 0; const held = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 } });
  const capacity: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "cancelled", value: "effect" }) });
    await held; return { payload: { kind: "succeeded", value: "done" }, evidence: { original: true }, measurements: [] };
  }, async reconcile() {
    reconciles++; const data = await (await fetch(`${server.url}/records`)).json() as { effects: { id: string }[] };
    if (reconciles === 1) return { payload: { kind: "unresolved", reason: { code: "PROVIDER_STILL_RUNNING", message: "check again", details: null } }, evidence: { receipt: data.effects[0]!.id }, measurements: [] };
    return { payload: { kind: "settled", result: { kind: "succeeded", value: "done" } }, evidence: { receipt: data.effects[0]!.id }, measurements: [] };
  } };
  node.registerCapacity(capacity, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  try {
    await node.start(); const run = await client.client.submit({ requestKey: "cancel-recheck-submit", agent: agentRef, input: null, config: null });
    await eventually(() => provider.records().requests.length === 1, "provider effect received");
    await client.client.requestCancel({ requestKey: "cancel-recheck", runID: run.runID, reason: "stop" });
    const row = await eventually(() => { const r = f.observer.query("SELECT * FROM actions WHERE run_id=?", [run.runID])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.outcome?.kind === "cancelled" && a.blocked ? r : false; }, "cancelled Action with unknown effect");
    const before = await admin.client.getAction({ actionID: row.id as string });
    f.clock.advance(5001);
    const queued = await admin.admin.recheckAction({ requestKey: "cancelled-recheck", actionID: before.id, expectedRevision: before.revision, reason: "check provider receipt" });
    assert.equal(queued.recheckRequested, true);
    const replacementSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const replacement = replacementSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    replacement.registerCapacity(capacity, { create() { return {}; } }); await replacement.start();
    const unresolved = await eventually(() => { const r = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [before.id])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.latestObservation?.source === "reconcile" && a; }, "unresolved reconciliation observed");
    assert.equal(unresolved.blocked.code, "PROVIDER_STILL_RUNNING"); assert.equal(unresolved.recheckRequested, false);
    await admin.admin.recheckAction({ requestKey: "cancelled-recheck-again", actionID: before.id, expectedRevision: unresolved.revision, reason: "check provider again" });
    const after = await eventually(() => { const r = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [before.id])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.latestObservation?.source === "reconcile" && a.latestObservation.id !== unresolved.latestObservation.id && a; }, "second reconciliation observed");
    assert.equal(reconciles, 2); assert.deepEqual(after.outcome, before.outcome); assert.equal(after.settledAt, before.settledAt);
    assert.equal(after.latestObservation.result.kind, "succeeded"); assert.equal(after.latestObservation.acceptedAsOutcome, false);
    assert.equal(provider.records().requests.length, 1);
  } finally { release(); }
});
