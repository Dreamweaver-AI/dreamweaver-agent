import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually } from "./fixtures/node.js";
import { processFixture } from "./fixtures/t22-control.js";

async function setup(t: TestContext, name: string, barrier?: { kind: string; when: "before" | "after" }, coordinatorOptions: object = {}) {
  const f = processFixture(t, name);
  const provider = f.start({ role: "provider" }), coordinator = f.start({ role: "coordinator", barrier, ...coordinatorOptions });
  const [p, c] = await Promise.all([provider.wait("ready"), coordinator.wait("ready")]);
  const client = await connectHarness({ endpoint: c.endpoint, tokenProvider: () => "alice-token" });
  const admin = await connectHarness({ endpoint: c.endpoint, tokenProvider: () => "admin-token" });
  t.after(async () => { await client.close({ timeoutMs: 50 }); await admin.close({ timeoutMs: 50 }); });
  const request = { requestKey: `t22-${name}`, agent: agentRef, input: null, config: { fixed: "v1" } };
  const node = (options: object = {}) => f.start({ role: "node", endpoint: c.endpoint, provider: p.endpoint, ...options });
  const records = async (): Promise<{ requests: any[]; effects: any[] }> => (await (await fetch(`${p.endpoint}/records`)).json()) as any;
  const run = () => JSON.parse(f.db().query("SELECT snapshot_json FROM runs WHERE id=(SELECT run_id FROM actions LIMIT 1)")[0]!.snapshot_json as string);
  const action = () => { const row = f.db().query("SELECT snapshot_json FROM actions LIMIT 1")[0]; return row ? JSON.parse(row.snapshot_json as string) : undefined; };
  const restart = async (at = 22_001, options: object = {}) => {
    const next = f.start({ role: "coordinator", ...coordinatorOptions, at, port: Number(new URL(c.endpoint).port), ...options });
    await next.wait("ready");
    return next;
  };
  const archive = async (extra: object = {}) => { const state = f.snapshot(); const external = await records(); assert.notEqual(p.pid, c.pid); assert.notEqual(p.pid, process.pid); f.save("evidence", { request, coordinatorPID: c.pid, providerPID: p.pid, ...extra, state, external }); };
  return { ...f, provider, coordinator, client, admin, request, node, records, run, action, restart, archive, endpoint: c.endpoint };
}
const waitFor = <T>(read: () => T | false | undefined, description: string) => eventually(read, description, 10_000);

test("T22 S1-active-core-cold-bridge", { timeout: 45_000 }, async t => {
  const f = await setup(t, "S1-active-core-cold-bridge");
  const oldNode = f.node({ hold: "driver" }); await oldNode.wait("ready"); await f.client.client.submit(f.request);
  const boundary = await oldNode.wait("driver"), before = f.snapshot();
  assert.equal(JSON.parse(before.runs[0]!.core_json as string).state, "started");
  assert.equal(before.frames.length, 1); assert.equal(before.actions.length, 0); assert.equal((await f.records()).requests.length, 0);
  await f.coordinator.kill("active Core with committed start frame; Driver not returned"); await oldNode.kill();
  const restarted = await f.restart(); const recovery = f.node({ nodeID: "node-b" }); await recovery.wait("ready");
  await waitFor(() => f.action()?.outcome?.kind === "succeeded" && f.run().outcome?.kind === "succeeded", "active frame resumes through formal cold bridge");
  assert.deepEqual(recovery.messages.find(m => m.phase === "driver").input, boundary.input);
  const after = f.snapshot(); assert.equal(after.frames.length, 2);
  assert.equal(after.frames[0]!.id, before.frames[0]!.id); assert.equal(after.frames[0]!.input_json, before.frames[0]!.input_json);
  assert(after.history.some(row => row.type === "core.recovery_suspend"));
  assert(after.history.some(row => row.type === "core.recovery_resume"));
  assert.equal((await f.records()).requests.length, 1);
  await f.archive({ boundary, before, restartedPID: restarted.child.pid });
});

for (const entry of [
  { name: "S1-before-accept", kind: "submit.applied", when: "before" },
  { name: "S1-after-accept-lost-response", kind: "submit.applied", when: "after" },
  { name: "S1-accepted-before-dispatch", kind: "core.suspend", when: "after" },
  { name: "S2-before-intent", kind: "action.execute_intent", when: "before" },
  { name: "S2-after-intent", kind: "action.execute_intent", when: "after" },
] as const) test(`T22 ${entry.name}`, { timeout: 45_000 }, async t => {
  const f = await setup(t, entry.name, entry);
  const oldNode = f.node(); await oldNode.wait("ready");
  const submitting = f.client.client.submit(f.request, { timeoutMs: 3_000 }).catch(error => error);
  const boundary = await f.coordinator.wait("boundary");
  const before = f.snapshot();
  assert.equal((await f.records()).requests.length, 0);
  if (entry.name === "S1-before-accept") assert.equal(before.runs.length, 0);
  else { assert.equal(before.runs.length, 1); assert.equal(before.actions.length, entry.name === "S1-after-accept-lost-response" ? 0 : 1); }
  await f.coordinator.kill("reached committed/precommit barrier"); await oldNode.kill();
  const response = await submitting;
  if (entry.name === "S1-after-accept-lost-response") assert.equal(response.info.disposition, "uncertain");
  const next = await f.restart(entry.name === "S1-before-accept" ? 1001 : 22_001);
  const recovery = f.node({ nodeID: "node-b" }); await recovery.wait("ready");
  const receipt = await f.client.client.submit(f.request);
  assert.deepEqual(await f.client.client.submit(f.request), receipt);
  assert.equal((await f.client.client.getRunByRequestKey({ requestKey: f.request.requestKey }))!.id, receipt.runID);
  if (entry.name === "S2-after-intent") {
    const blocked = await waitFor(() => f.action()?.blocked?.code === "NO_EXTERNAL_PROOF" && f.action(), "intent committed without safe external evidence");
    assert.equal(blocked.outcome, null); assert.equal(blocked.executionCount, 1);
    assert.equal((await f.records()).requests.length, 0);
    assert.equal(recovery.messages.filter(m => m.phase === "execute").length, 0);
    assert.equal(blocked.latestAttempt.recovering, true);
  } else {
    await waitFor(() => f.action()?.outcome?.kind === "succeeded" && f.run().outcome?.kind === "succeeded", "original task completes");
    assert.equal((await f.records()).requests.length, 1);
  }
  const after = f.snapshot();
  assert.equal(after.runs.length, 1); assert.equal(after.actions.length, 1);
  if (before.runs.length) assert.equal(after.runs[0]!.id, before.runs[0]!.id);
  if (before.actions.length) assert.equal(after.actions[0]!.id, before.actions[0]!.id);
  if (entry.name.startsWith("S2")) { assert.equal(after.business_attempts.length, 2); assert.notEqual(after.business_attempts[0]!.id, after.business_attempts[1]!.id); }
  await f.archive({ boundary, before, restartedPID: next.child.pid, recoveredNodePID: recovery.child.pid });
});

for (const mode of ["idempotent", "opaque", "spooled"] as const) test(`T22 S3-effect-${mode}`, { timeout: 45_000 }, async t => {
  const f = await setup(t, `S3-effect-${mode}`);
  const original = f.node({ behavior: mode === "opaque" ? "opaque" : undefined, spool: true, hold: mode === "spooled" ? "spooled" : "effect" });
  await original.wait("ready"); const receipt = await f.client.client.submit(f.request);
  const boundary = await original.wait(mode === "spooled" ? "spooled" : "effect");
  const before = f.snapshot(), oldAction = f.action();
  const readSpool = () => { const db = new DatabaseSync(join(f.directory, "spool", "report-spool.sqlite"), { readOnly: true }); try { return db.prepare("SELECT * FROM reports").all(); } finally { db.close(); } };
  assert.equal(before.action_reports.length, 0); assert.equal(oldAction.outcome, null);
  const effects = await f.records(); assert.equal(effects.requests.length, 1); assert.equal(effects.effects.length, 1);
  assert.equal(effects.requests[0].reportedWriter.pid, original.child.pid);
  await original.kill("provider effect confirmed; report not delivered");
  // The spool owns an EXCLUSIVE SQLite lock. Inspect only after confirmed death.
  const spoolBefore = readSpool();
  // Advance only the coordinator's injected clock. Node monotonic time is real.
  f.coordinator.child.send({ kind: "clock", at: mode === "spooled" ? 121_001 : 22_001 }); await f.coordinator.wait("clock");
  const replacement = f.node({ nodeID: mode === "spooled" ? "node-a" : "node-b", spool: mode === "spooled", behavior: mode === "opaque" ? "opaque" : mode === "idempotent" ? "retryable" : undefined });
  await replacement.wait("ready");
  if (mode === "opaque") {
    const blocked = await waitFor(() => f.action()?.blocked?.code === "OPAQUE_EFFECT" && f.action(), "opaque remains inspectable");
    assert.equal(blocked.outcome, null); assert.equal(blocked.executionCount, 1);
    assert.equal((await f.records()).requests.length, 1);
    // Cancellation terminates management, retains unknown effect, and does not auto-reconcile.
    await f.client.client.requestCancel({ requestKey: "opaque-cancel", runID: receipt.runID, reason: "stop" });
    await waitFor(() => f.action()?.outcome?.kind === "cancelled", "cancelled opaque action");
    const beforeRecheck = f.action(), settledAt = beforeRecheck.settledAt;
    const reconciles = replacement.messages.filter(m => m.phase === "reconcile").length;
    await f.coordinator.kill("cancelled unknown effect restart"); const next = await f.restart(22_002);
    await waitFor(() => f.run().outcome?.kind === "cancelled" &&
      f.db().query("SELECT id FROM work_items WHERE kind='cancel_cleanup' AND stage='pending'").length === 0, "cancellation cleanup finished");
    const attemptsBeforeClaim = f.snapshot().business_attempts;
    next.child.send({ kind: "arm-claim", token: "cancelled-action-claim", nodeID: "node-b" });
    const claim = await next.wait("cancelled-action-claim");
    assert.equal(claim.value.assignment, null, "available worker must not receive automatic reconciliation");
    assert.deepEqual(f.snapshot().business_attempts, attemptsBeforeClaim);
    assert.equal(replacement.messages.filter(m => m.phase === "reconcile").length, reconciles);
    f.save("cancelled-action-claim", { claim, attempts: attemptsBeforeClaim, action: f.action() });
    await replacement.kill();
    const recheck = f.node({ nodeID: "node-c", hold: "reconcile", behavior: "opaque" }); await recheck.wait("ready");
    const request = { requestKey: "opaque-recheck", actionID: oldAction.id, expectedRevision: f.action().revision, reason: "explicit external audit" };
    const queued = await f.admin.admin.recheckAction(request);
    const entered = await recheck.wait("reconcile"); assert.equal(f.action().latestAttempt.mode, "recheck-only");
    await recheck.kill("recheck-only active"); await next.kill("recheck-only coordinator restart");
    const restarted = await f.restart(45_000);
    const final = f.node({ nodeID: "node-d", behavior: "opaque" }); await final.wait("ready");
    await waitFor(() => f.action()?.latestAttempt?.id !== entered.attemptID && f.action()?.latestAttempt?.finishedAt !== null && f.action()?.blocked?.code === "OPAQUE_EFFECT", "recovered recheck-only remains unresolved");
    assert.equal(f.action().latestAttempt.mode, "recheck-only"); assert.equal(f.action().latestAttempt.executeDispatched, false);
    assert.equal(f.action().outcome.kind, "cancelled"); assert.equal(f.action().settledAt, settledAt);
    assert.deepEqual(await f.admin.admin.recheckAction(request), queued);
    const knownRequest = { requestKey: "opaque-known-audit", actionID: oldAction.id, expectedRevision: f.action().revision,
      resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: "effect-result" }, measurements: [] },
      evidence: { providerReceipt: effects.effects[0], originalExecutorKilled: boundary.pid } };
    await f.admin.admin.resolveAction(knownRequest);
    await waitFor(() => f.action()?.latestObservation?.result?.kind === "succeeded", "known external fact remains separate from cancellation");
    assert.equal(f.action().latestObservation.acceptedAsOutcome, false);
    assert.equal(f.action().outcome.kind, "cancelled"); assert.equal(f.action().settledAt, settledAt);
    assert.equal((await f.records()).requests.length, 1);
    await f.archive({ boundary, before, spoolBefore, recheckRequest: request, knownRequest, recheckBoundary: entered, restartedPID: restarted.child.pid });
  } else {
    await waitFor(() => f.action()?.outcome?.kind === "succeeded" && f.run().outcome?.kind === "succeeded", "effect result recovered");
    const after = await f.records(); assert.equal(after.effects.length, 1);
    assert.equal(after.requests.length, mode === "idempotent" ? 2 : 1);
    assert.equal(after.effects[0].id, effects.effects[0].id);
    assert.equal(f.action().id, oldAction.id);
    if (mode === "spooled") {
      assert.equal(spoolBefore.filter(row => row.report !== null).length, 1);
      const oldObservation = f.db().query("SELECT * FROM action_observations WHERE attempt_id=?", [boundary.attemptID]);
      assert.equal(oldObservation.length, 1);
      const acknowledged = await replacement.wait("spool-removed");
      assert.deepEqual(acknowledged.remainingActionIDs, []);
    }
    await f.archive({ boundary, before, spoolBefore, spoolAcknowledgement: mode === "spooled" ? await replacement.wait("spool-removed") : undefined, recoveredNodePID: replacement.child.pid });
  }
});

test("T22 S6-recheck-only-retryable-restart", { timeout: 45_000 }, async t => {
  const f = await setup(t, "S6-recheck-only-retryable-restart");
  const original = f.node({ behavior: "throw-after-effect" }); await original.wait("ready"); const run = await f.client.client.submit(f.request);
  const effect = await original.wait("effect");
  await waitFor(() => f.action()?.blocked, "lost response blocks original idempotent effect");
  await original.kill("original executor stopped after completion diagnostic");
  const processing = f.node({ nodeID: "node-b", hold: "reconcile", behavior: "retryable" }); await processing.wait("ready");
  const request = { requestKey: "recheck-only", actionID: effect.actionID, expectedRevision: f.action().revision, reason: "read provider evidence" };
  const queued = await f.admin.admin.recheckAction(request);
  const boundary = await processing.wait("reconcile"), before = f.snapshot();
  assert.equal(f.action().latestAttempt.mode, "recheck-only");
  await processing.kill("recheck-only processing active"); await f.coordinator.kill("persisted recheck-only attempt");
  const restarted = await f.restart(22_001);
  const recovery = f.node({ nodeID: "node-c", behavior: "retryable" }); await recovery.wait("ready");
  await waitFor(() => f.action()?.latestAttempt?.id !== boundary.attemptID && f.action()?.latestAttempt?.finishedAt !== null && f.action()?.blocked, "recovered only-recheck records retry suggestion");
  const result = f.action(); assert.equal(result.latestAttempt.mode, "recheck-only"); assert.equal(result.latestAttempt.executeDispatched, false);
  assert.equal(result.outcome, null); assert.equal(result.executionCount, 1);
  assert.equal(recovery.messages.filter(m => m.phase === "execute").length, 0); assert.equal((await f.records()).requests.length, 1);
  assert.deepEqual(await f.admin.admin.recheckAction(request), queued);
  const knownRequest = { requestKey: "settle-known-idempotent", actionID: effect.actionID, expectedRevision: result.revision,
    resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: "effect-result" }, measurements: [] }, evidence: { providerReceipt: (await f.records()).effects[0] } };
  await f.admin.admin.resolveAction(knownRequest);
  await waitFor(() => f.run().outcome?.kind === "succeeded", "explicit known result completes original task");
  assert.equal(f.run().id, run.runID); assert.equal((await f.records()).requests.length, 1);
  await f.archive({ boundary, effect, before, recheckRequest: request, knownRequest, restartedPID: restarted.child.pid });
});

test("T22 S4-result-before-followup", { timeout: 45_000 }, async t => {
  const f = await setup(t, "S4-result-before-followup", { kind: "report.observed", when: "after" });
  const worker = f.node(); await worker.wait("ready"); const receipt = await f.client.client.submit(f.request);
  const boundary = await f.coordinator.wait("boundary"), before = f.snapshot(), original = f.action();
  assert.equal(original.outcome.kind, "succeeded"); assert.equal(before.facts.length, 1); assert.equal(before.frames.length, 1);
  await f.coordinator.kill("result committed, driver not consumed"); await worker.kill();
  const restarted = await f.restart(); const recovery = f.node({ nodeID: "node-b" }); await recovery.wait("ready");
  await waitFor(() => f.run().outcome?.kind === "succeeded", "followup resumed");
  const after = f.snapshot();
  assert.equal(after.frames.length, 2); assert.equal(after.facts.length, 1); assert.equal(after.frame_facts.length, 1);
  assert.deepEqual(after.facts, before.facts); assert.deepEqual(f.action().outcome, original.outcome);
  assert.equal(f.action().outcomeObservationID, original.outcomeObservationID);
  assert.equal(after.action_observations.length, 1); assert.equal((await f.records()).requests.length, 1);
  const input = recovery.messages.find(m => m.phase === "driver").input;
  assert.equal(input.continuation.entry, "after-effect"); assert.equal(input.continuation.state.fixed, "v1");
  assert.equal(input.wake.kind, "results"); assert.equal(input.wake.facts.length, 1);
  assert.equal(input.wake.facts[0].id, before.facts[0]!.id);
  assert.equal((await f.client.client.getCommand({ requestKey: f.request.requestKey }))!.status, "applied");
  assert.equal((await f.client.client.getRunByRequestKey({ requestKey: f.request.requestKey }))!.id, receipt.runID);
  const terminal = f.run(); await f.client.client.requestCancel({ requestKey: "after-completion", runID: receipt.runID, reason: "too late" });
  assert.deepEqual(f.run().outcome, terminal.outcome); assert.equal(f.run().cancellation, null);
  assert.deepEqual(f.action().outcome, original.outcome);
  await f.archive({ boundary, before, restartedPID: restarted.child.pid, recoveredInput: input });
});

test("T22 S4-long-wait-timeout", { timeout: 45_000 }, async t => {
  const f = await setup(t, "S4-long-wait-timeout", { kind: "core.suspend", when: "after" });
  const worker = f.node({ timeoutMs: 3_600_000 }); await worker.wait("ready"); await f.client.client.submit(f.request);
  const boundary = await f.coordinator.wait("boundary"), before = f.snapshot(), wait = before.waits[0]!;
  await f.coordinator.kill("long wait committed"); await worker.kill();
  const restarted = await f.restart(3_601_001);
  const recovery = f.node({ nodeID: "node-b", hold: "effect" }); await recovery.wait("ready");
  await waitFor(() => f.run().outcome?.kind === "succeeded", "original timeout continuation");
  const input = recovery.messages.find(m => m.phase === "driver").input;
  assert.equal(input.wake.kind, "timeout"); assert.equal(input.wake.waitID, wait.id);
  const after = f.snapshot(); assert.equal(after.frames.length, 2); assert.equal(after.waits.length, 1);
  assert.equal(after.waits[0]!.deadline_at, wait.deadline_at); assert.equal(after.waits[0]!.id, wait.id);
  assert.equal(input.continuation.entry, "after-effect"); assert.equal(input.run.agent.version, "1");
  await f.archive({ boundary, before, restartedPID: restarted.child.pid, recoveredInput: input, clock: "coordinator injected; one hour skipped, process restart real" });
});

test("T22 S7-preparation-total-deadline", { timeout: 45_000 }, async t => {
  const f = await setup(t, "S7-preparation-total-deadline", { kind: "validation.claimed", when: "after" }, { assignmentTTLms: 2000 });
  const worker = f.node(); await worker.wait("ready"); const pending = f.client.client.submit(f.request, { timeoutMs: 3_000 }).catch(error => error);
  const boundary = await f.coordinator.wait("boundary"), before = f.snapshot(), round = before.prepare_rounds[0]!;
  assert.equal(before.runs.length, 0); assert.equal(round.deadline_at, 21_000);
  await f.coordinator.kill("validation assignment committed, report not returned"); await worker.kill(); await pending;
  const intermediate = await f.restart(3001, { barrier: { kind: "validation.claimed", when: "after" } });
  const recovery = f.node({ nodeID: "node-b" }); await recovery.wait("ready");
  const reassignedBoundary = await intermediate.wait("boundary"), reassigned = f.snapshot();
  assert.equal(reassigned.prepare_rounds[0]!.id, round.id); assert.equal(reassigned.prepare_rounds[0]!.deadline_at, round.deadline_at);
  assert.equal(reassigned.validation_jobs[0]!.id, before.validation_jobs[0]!.id);
  assert(Number(reassigned.validation_jobs[0]!.assignment_epoch) > Number(before.validation_jobs[0]!.assignment_epoch));
  assert.notEqual(reassigned.validation_jobs[0]!.assignment_id, before.validation_jobs[0]!.assignment_id);
  await intermediate.kill("reassigned within original preparation round"); await recovery.kill();
  const restarted = await f.restart(21_001);
  const final = f.node({ nodeID: "node-c" }); await final.wait("ready");
  await assert.rejects(f.client.client.submit(f.request), error => error instanceof HarnessError && error.info.code === "VERSION_UNAVAILABLE" && error.info.disposition === "rejected");
  const command = await f.client.client.getCommand({ requestKey: f.request.requestKey }); assert.equal(command!.status, "rejected");
  assert.equal(f.db().query("SELECT * FROM runs").length, 0); assert.equal(f.db().query("SELECT deadline_at FROM prepare_rounds WHERE id=?", [round.id])[0]!.deadline_at, round.deadline_at);
  assert.equal((await f.records()).requests.length, 0);
  await f.archive({ boundary, before, reassignedBoundary, reassigned, restartedPID: restarted.child.pid, clock: "injected absolute time crosses original preparation deadline" });
});

test("T22 S5-cancel-first-late-success", { timeout: 45_000 }, async t => {
  const f = await setup(t, "S5-cancel-first-late-success", { kind: "cancel.request", when: "after" });
  const worker = f.node({ hold: "effect" }); await worker.wait("ready"); const receipt = await f.client.client.submit(f.request);
  const effect = await worker.wait("effect");
  const request = { requestKey: "cancel-first", runID: receipt.runID, reason: "first cause" };
  const pending = f.client.client.requestCancel(request, { timeoutMs: 3000 }).catch(error => error);
  const boundary = await f.coordinator.wait("boundary"), before = f.snapshot();
  await f.coordinator.kill("cancel barrier committed, cleanup not completed"); await pending;
  const restarted = await f.restart(1001);
  worker.child.send({ kind: "finish" });
  await waitFor(() => f.action()?.outcome?.kind === "cancelled" && f.action()?.latestObservation?.result?.kind === "succeeded", "late success retained as observation");
  assert.equal(f.action().latestObservation.acceptedAsOutcome, false);
  assert.equal(f.action().executionCount, 1); assert.equal((await f.records()).requests.length, 1);
  assert.equal(f.run().outcome.kind, "cancelled"); assert.equal(f.run().cancellation.reason, "first cause");
  const first = await f.client.client.requestCancel(request); assert.deepEqual(await f.client.client.requestCancel(request), first);
  await f.archive({ boundary, effect, before, restartedPID: restarted.child.pid });
});

for (const mode of ["valid", "expired"] as const) test(`T22 S8-restart-lease-${mode}`, { timeout: 45_000 }, async t => {
  const f = await setup(t, `S8-restart-lease-${mode}`);
  const worker = f.node({ hold: "effect" }); await worker.wait("ready"); await f.client.client.submit(f.request);
  const effect = await worker.wait("effect"), before = f.snapshot(), original = f.action();
  await f.coordinator.kill("inflight external effect, original node remains alive");
  const restarted = mode === "valid"
    ? f.start({ role: "coordinator", at: 1001, port: Number(new URL(f.endpoint).port), holdActivation: true })
    : await f.restart(22_001);
  if (mode === "valid") {
    const paused = await restarted.wait("activation-paused");
    await assert.rejects(connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }),
      error => error instanceof HarnessError && error.info.code === "TRANSPORT_UNCERTAIN");
    // Exercise the live node during startup, not only a client handshake.
    await worker.wait("node-error", message => message.at >= paused.at && message.disposition === "uncertain");
    restarted.child.send({ kind: "activate" }); await restarted.wait("ready");
    const verified = await restarted.wait("lease-verified");
    assert.equal(verified.params.grant.attemptID, effect.attemptID);
    worker.child.send({ kind: "finish" });
    await waitFor(() => f.action()?.outcome?.kind === "succeeded", "valid original lease settles after verification");
    assert.equal(f.action().latestObservation.acceptedAsOutcome, true); assert.equal(f.snapshot().business_attempts.length, 1);
  } else {
    const replacement = f.node({ nodeID: "node-b", hold: "reconcile" }); await replacement.wait("ready");
    const entered = await replacement.wait("reconcile");
    assert.notEqual(entered.attemptID, effect.attemptID);
    assert.equal(f.action().outcome, null);
    replacement.child.send({ kind: "finish" });
    await waitFor(() => f.action()?.outcome?.kind === "succeeded", "new owner uses external evidence");
    const outcomeObservationID = f.action().outcomeObservationID;
    assert.equal(outcomeObservationID, f.action().latestObservation.id);
    assert.equal(f.action().latestObservation.attemptID, entered.attemptID);
    worker.child.send({ kind: "finish" });
    await waitFor(() => f.db().query("SELECT * FROM action_observations WHERE attempt_id=?", [effect.attemptID]).length === 1, "stale report retained after new authoritative outcome");
    assert.equal(f.action().outcomeObservationID, outcomeObservationID);
    assert.equal(f.action().latestObservation.acceptedAsOutcome, false);
    assert.equal(f.action().latestObservation.attemptID, effect.attemptID);
    assert.equal(f.snapshot().business_attempts.length, 2);
  }
  assert.equal(f.action().id, original.id); assert.equal((await f.records()).requests.length, 1);
  await f.archive({ effect, before, restartedPID: restarted.child.pid, nodeMonotonicClock: "real", coordinatorClock: "injected" });
});

test("T22 S5-deep-cleanup-restart", { timeout: 45_000 }, async t => {
  const f = processFixture(t, "S5-deep-cleanup-restart"), provider = f.start({ role: "provider" });
  const p = await provider.wait("ready"), databasePath = join(f.directory, "coordinator.sqlite");
  const original = f.start({}, "t14-cleanup-coordinator.ts", [databasePath, "prepare", p.endpoint]);
  const boundary = await original.wait("boundary"), before = f.snapshot();
  assert(boundary.blockedBatches > 0);
  const middle = JSON.parse(before.runs.find(row => row.id === boundary.middleID)!.snapshot_json as string);
  assert.equal(middle.outcome.kind, "succeeded");
  const records = async (): Promise<any> => (await (await fetch(`${p.endpoint}/records`)).json());
  const external = await records(); assert.equal(external.requests.length, 1);
  await original.kill("one descendant cleanup committed, next held");
  const restarted = f.start({}, "t14-cleanup-coordinator.ts", [databasePath, "recover", p.endpoint]);
  const ready = await restarted.wait("recover");
  await waitFor(() => f.db().query("SELECT * FROM work_items WHERE kind='cancel_cleanup' AND stage<>'done'").length === 0, "all descendant cleanup resumes");
  const after = f.snapshot(); assert.equal(after.runs.length, 3); assert.equal(after.actions.length, 4); assert.equal(after.remote_run_links.length, 2);
  assert.equal(JSON.parse(after.runs.find(row => row.id === boundary.middleID)!.snapshot_json as string).outcome.kind, "succeeded");
  for (const row of after.actions.filter(row => row.run_id === boundary.grandID)) assert.equal(JSON.parse(row.snapshot_json as string).outcome.kind, "cancelled");
  assert.deepEqual(await records(), external); assert.deepEqual(after.frames, before.frames);
  const identities = (state: typeof before) => state.remote_run_links.map(row => [row.action_id, row.child_run_id]);
  assert.deepEqual(identities(after), identities(before));
  f.save("evidence", { requestKey: "t14-process-tree", boundary, restartedPID: ready.pid, providerPID: p.pid, before, state: after, external });
});
