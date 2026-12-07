// Copied into the isolated caller/scripts directory by demo.mjs. Assertions and
// fault control stay here; the integration examples above contain neither.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectHarness, HarnessError, type ActionView, type ErrorCode, type HarnessSession } from "@dreamweaver_ai/agent/harness";
import { actions, connectCaller, remember, request, required, saveRunID, waitForRun } from "../state.js";
import { submitText } from "../normal.js";
import { recoverSubmission } from "../recover.js";
import { adopt, cancel, connectAdmin, recheck, settleFromReceipt } from "../admin.js";

const mode = process.argv[2] ?? "normal";
const evidence: { label: string; value: unknown }[] = [];
function record(label: string, value: unknown) { evidence.push({ label, value }); console.log(JSON.stringify({ label, value })); }
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  let interval = 100;
  let last: T | undefined;
  while (Date.now() < deadline) {
    const value = await read(); last = value; if (done(value)) return value;
    await delay(Math.min(interval, Math.max(1, deadline - Date.now()))); interval = Math.min(800, interval * 2);
  }
  record("deadline-observation", last);
  throw new Error("Acceptance observation deadline exceeded; original identities remain in journal");
}
async function provider(path = "/audit", body?: unknown) {
  const response = await fetch(`${required("EFFECT_ENDPOINT")}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${required(path.startsWith("/control") ? "T21_CONTROL_TOKEN" : "EFFECT_AUDIT_TOKEN")}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  return response.json() as Promise<any>;
}
async function denied(operation: () => Promise<unknown>, code: ErrorCode, disposition = "rejected") {
  await assert.rejects(operation, error => {
    assert(error instanceof HarnessError); assert.equal(error.info.code, code); assert.equal(error.info.disposition, disposition);
    record("expected-error", { code: error.info.code, disposition: error.info.disposition }); return true;
  });
}
async function actionFor(session: HarnessSession, runID: string, done: (action: ActionView) => boolean) {
  const items = await until(() => actions(session, runID), items => items.length === 1 && done(items[0]!));
  return items[0]!;
}
async function recheckAfterCancellation(session: HarnessSession, actionID: string) {
  let round = 0;
  return until(async () => {
    const current = await session.client.getAction({ actionID });
    try { return await recheck(session, `cancel-recheck-${round++}`, current); }
    catch (error) {
      // A cancelled Attempt may retain an unexpired processing lease. The
      // public API reports this as a definite rejection, not an unknown write.
      if (!(error instanceof HarnessError) || error.info.disposition !== "rejected"
        || !["STATE_CONFLICT", "REVISION_CONFLICT"].includes(error.info.code)) throw error;
      record("recheck-not-yet-idle", { actionID, code: error.info.code, disposition: error.info.disposition });
      return null; // A later management command gets a new key only after rejection.
    }
  }, value => value !== null);
}
async function history(session: HarnessSession, actionID: string) {
  const items = []; let cursor: string | undefined;
  do {
    const page = await session.client.getHistory({ subject: { kind: "action", actionID }, limit: 20, ...(cursor ? { cursor } : {}) });
    items.push(...page.items); cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

let caller = await connectCaller();
const admin = await connectAdmin();
try {
  record("session", { binding: caller.binding, callerPID: process.pid });
  const pointer = await caller.client.getVersion({ kind: "capacity", id: "t21.process-text" });
  record("registered-default", pointer);
  if (!pointer.ref) {
    assert.equal(pointer.revision, 0);
    record("initial-adoption", await adopt(admin, "initial-adoption", "1", { reason: "Local baseline: reviewed ASCII uppercase contract, version 1; not a production evaluation" }));
  }
  if (mode === "normal" || mode === "all") {
    const result = await submitText(caller);
    assert.equal(result.state, "completed");
    assert.deepEqual(result.run?.outcome, { kind: "succeeded", value: "HELLO HARNESS" });
    result.actions = await actions(caller, result.runID);
    const action = result.actions[0]!;
    assert.equal(action.request.input, "hello harness"); assert.equal(action.original.input, "  hello harness  ");
    assert.equal(action.request.target.version, "1");
    assert.deepEqual(action.latestObservation?.measurements, [{ name: "text.characters", value: 13, unit: "character" }]);
    assert.equal(action.latestObservation?.acceptedAsOutcome, true);
    const receipts = await provider(); assert.equal(receipts.receipts.find((r: any) => r.actionID === action.id)?.output, "HELLO HARNESS");
    record("normal", result); record("normal-history", await history(caller, action.id));
    // Admin management scope does not grant access to another principal's commands.
    assert.equal(await admin.client.getCommand({ requestKey: result.requestKey }), null);
    await denied(() => caller.admin.adoptVersion({ requestKey: randomUUID(), kind: "capacity", ref: { id: "t21.process-text", version: "2" }, expectedRevision: 1, evidence: { reason: "unauthorized" } }), "FORBIDDEN");
    const outsider = await connectHarness({ endpoint: required("HARNESS_ENDPOINT"), tokenProvider: () => required("HARNESS_OUTSIDER_TOKEN") });
    try { await denied(() => outsider.client.getRun({ runID: result.runID }), "FORBIDDEN"); }
    finally { await outsider.close(); }
    const invalid = request(caller, "invalid-input", 42);
    await denied(() => caller.client.submit(invalid), "INVALID_ARGUMENT");
    const count = (await provider()).requests.length;
    const forbidden = await submitText(caller, "policy-denied", "  private:document  ");
    assert.equal(forbidden.state, "blocked"); assert.equal(forbidden.run?.blocked?.code, "FORBIDDEN");
    assert.equal((await provider()).requests.length, count);
    record("final-policy-denied", forbidden);
    await cancel(caller, "policy-denied-cancel", forbidden.runID);
  }
  if (mode === "uncertain" || mode === "all") {
    const saved = request(caller, "uncertain", "  same request  ");
    const armed = await fetch(`${required("HARNESS_ENDPOINT")}/control/drop-submit`, { method: "POST",
      headers: { authorization: `Bearer ${required("T21_CONTROL_TOKEN")}`, "content-type": "application/json" }, body: JSON.stringify({ requestKey: saved.requestKey }) });
    assert.equal(armed.status, 200);
    await denied(() => caller.client.submit(saved), "TRANSPORT_UNCERTAIN", "uncertain");
    await caller.close(); caller = await connectCaller();
    const result = await recoverSubmission(caller, "uncertain");
    assert.equal(result.state, "completed"); assert.deepEqual(result.run?.outcome, { kind: "succeeded", value: "SAME REQUEST" });
    assert.equal((await caller.client.submit(saved)).runID, result.runID);
    await denied(() => caller.client.submit({ ...saved, input: "changed" }), "REQUEST_CONFLICT");
    result.actions = await actions(caller, result.runID);
    assert.equal((await provider()).requests.filter((r: any) => r.actionID === result.actions[0]!.id).length, 1);
    record("uncertain-recovered", result);
  }
  if (mode === "cancel" || mode === "all") {
    await provider("/control", { next: "drop" });
    const blocked = await submitText(caller, "unknown-effect", "  inspect receipt  ");
    assert.equal(blocked.state, "blocked");
    let action = await actionFor(caller, blocked.runID, a => !!a.blocked && !!a.latestAttempt?.finishedAt);
    record("unknown-effect-blocked", action);
    await recheck(admin, "unknown-recheck", action);
    action = await actionFor(caller, blocked.runID, a => a.latestObservation?.source === "reconcile" && !!a.latestAttempt?.finishedAt);
    assert.equal(action.latestAttempt?.mode, "recheck-only");
    assert.equal(action.blocked?.code, "RECEIPT_NOT_VISIBLE");
    assert.deepEqual(action.latestObservation?.measurements, [{ name: "provider.lookups", value: 1, unit: "query" }]);
    record("unresolved-recheck", action);
    const settled = await settleFromReceipt(admin, "unknown-settle", action);
    assert.equal(settled.latestObservation?.source, "operator"); assert.equal(settled.outcome?.kind, "succeeded");
    const before = await history(caller, action.id);
    assert.deepEqual(await settleFromReceipt(admin, "unknown-settle", action), settled);
    assert.deepEqual(await history(caller, action.id), before);
    record("operator-settled", settled); record("operator-history", before);
    const completed = await waitForRun(caller, blocked.requestKey, blocked.runID);
    assert.equal(completed.state, "completed"); assert.deepEqual(completed.run?.outcome, { kind: "succeeded", value: "INSPECT RECEIPT" });

    await provider("/control", { next: "hold" });
    const saved = request(caller, "cancel", "  late effect  ");
    const accepted = await caller.client.submit(saved); saveRunID(caller, "cancel", saved.requestKey, accepted.runID);
    action = await actionFor(caller, accepted.runID, a => a.status === "running" && a.latestAttempt?.executeDispatched === true);
    await until(() => provider(), audit => audit.held.includes(action.id));
    const stoppedWait = await waitForRun(caller, saved.requestKey, accepted.runID, { timeoutMs: 150 });
    assert.equal(stoppedWait.state, "timeout"); assert.equal((await caller.client.getRun({ runID: accepted.runID })).cancelRequested, false);
    const controller = new AbortController(); controller.abort();
    assert.equal((await waitForRun(caller, saved.requestKey, accepted.runID, { signal: controller.signal })).state, "aborted");
    record("cancel-receipt", await cancel(caller, "cancel-command", accepted.runID));
    const cancelled = await until(() => caller.client.getRun({ runID: accepted.runID }), run => run.lifecycle === "completed");
    assert.equal(cancelled.outcome?.kind, "cancelled");
    const lateReceipt = await provider("/control/release", { actionID: action.id, dropResponse: true });
    record("effect-after-run-cancel", { run: cancelled, receipt: lateReceipt });
    action = await actionFor(caller, accepted.runID, a => a.outcome?.kind === "cancelled" && !!a.blocked && a.latestObservation?.source === "execute");
    await recheckAfterCancellation(admin, action.id);
    action = await actionFor(caller, accepted.runID, a => a.latestObservation?.source === "reconcile" && a.latestObservation.result?.kind === "succeeded" && !!a.latestAttempt?.finishedAt);
    assert.equal(action.outcome?.kind, "cancelled"); assert.equal(action.latestObservation?.acceptedAsOutcome, false);
    assert.deepEqual(await caller.client.getRun({ runID: accepted.runID }).then(r => r.outcome), cancelled.outcome);
    assert.equal((await provider()).requests.filter((r: any) => r.actionID === action.id).length, 1);
    record("cancelled-with-observed-effect", action); record("cancel-history", await history(caller, action.id));
  }
  if (mode === "versions" || mode === "all") {
    await provider("/control", { next: "hold" });
    const saved = request(caller, "in-flight-v1", "  pinned version  ");
    const accepted = await caller.client.submit(saved); saveRunID(caller, "in-flight-v1", saved.requestKey, accepted.runID);
    const fixed = await actionFor(caller, accepted.runID, a => a.latestAttempt?.executeDispatched === true);
    await until(() => provider(), audit => audit.held.includes(fixed.id));
    assert.equal(fixed.request.target.version, "1");
    const probe = await submitText(caller, "candidate-v2", "  version probe  ", { capacityVersion: "2" });
    assert.deepEqual(probe.run?.outcome, { kind: "succeeded", value: "VERSION PROBE" });
    probe.actions = await actions(caller, probe.runID);
    assert.equal(probe.actions[0]?.request.target.version, "2");
    const proof = await provider(`/audit/${probe.actions[0]!.id}`);
    record("adopt-v2", await adopt(admin, "adopt-v2", "2", { reason: "Explicit fixed-v2 probe matches ASCII contract", runID: probe.runID, receiptID: proof.id }));
    assert.equal((await caller.client.getAction({ actionID: fixed.id })).request.target.version, "1");
    const next = await submitText(caller, "default-v2", "  new default  ");
    next.actions = await actions(caller, next.runID);
    assert.equal(next.state, "completed"); assert.equal(next.actions[0]?.request.target.version, "2");
    await provider("/control/release", { actionID: fixed.id });
    const old = await waitForRun(caller, saved.requestKey, accepted.runID);
    old.actions = await actions(caller, old.runID);
    assert.equal(old.state, "completed"); assert.equal(old.actions[0]?.request.target.version, "1");
    record("rollback-v1", await adopt(admin, "rollback-v1", "1", { reason: "Demonstrate controlled rollback to baseline without undoing effects", previousProbeRunID: probe.runID }));
    const rolled = await submitText(caller, "default-v1", "  rolled back  ");
    rolled.actions = await actions(caller, rolled.runID);
    assert.equal(rolled.state, "completed"); assert.equal(rolled.actions[0]?.request.target.version, "1");
    assert.equal((await provider(`/audit/${next.actions[0]!.id}`)).version, "2");
    record("version-results", { fixed: old, explicitProbe: probe, adoptedDefault: next, rolledBackDefault: rolled });
  }
  record("provider-audit", await provider());
  record("passed", { mode });
} finally {
  writeFileSync(join(required("T21_OUTPUT"), `${mode}.json`), JSON.stringify(evidence, null, 2));
  await caller.close(); await admin.close();
}
