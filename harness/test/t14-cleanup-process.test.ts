import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import type { ActionView, RunView } from "../src/contract/index.js";
import { BusinessLeaseService } from "../src/execution/lease.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

type Ready = { phase: string; pid: number; endpoint: string; rootID: string; middleID: string; grandID: string; partialActionID: string; blockedBatches: number };
function ready(child: ChildProcess): Promise<Ready> {
  return new Promise((resolve, reject) => {
    const remove = () => { child.off("message", message); child.off("exit", exited); child.off("error", failed); };
    const message = (value: unknown) => { remove(); resolve(value as Ready); };
    const exited = (code: number | null, signal: NodeJS.Signals | null) => { remove(); reject(new Error(`T14 fixture exited before boundary: ${code}/${signal}`)); };
    const failed = (error: Error) => { remove(); reject(error); };
    child.once("message", message); child.once("exit", exited); child.once("error", failed);
  });
}
async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit"); assert.equal(child.kill("SIGKILL"), true); await exited;
}

test("T14 real process death resumes partially committed deep cleanup through a completed middle Run", { timeout: 30_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t14-cleanup-process-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite")), server = await startEffectServer(provider);
  const children: ChildProcess[] = [];
  let observer: SQLiteStore | undefined, client: Awaited<ReturnType<typeof connectHarness>> | undefined;
  t.after(async () => {
    await client?.close(); for (const child of children) await kill(child);
    observer?.close(); await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true });
  });
  const launch = (mode: "prepare" | "recover") => {
    const child = fork(fileURLToPath(new URL("./fixtures/t14-cleanup-coordinator.ts", import.meta.url)), [databasePath, mode, server.url],
      { windowsHide: true, execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    children.push(child); return child;
  };
  const original = launch("prepare"), boundary = await ready(original);
  assert.equal(boundary.phase, "boundary"); assert.notEqual(boundary.pid, process.pid); assert(boundary.blockedBatches > 0);
  observer = new SQLiteStore(databasePath, { readOnly: true });
  const db = observer;
  const run = (id: string): RunView => JSON.parse(db.query("SELECT snapshot_json FROM runs WHERE id=?", [id])[0]!.snapshot_json as string);
  const action = (id: string): ActionView => JSON.parse(db.query("SELECT snapshot_json FROM actions WHERE id=?", [id])[0]!.snapshot_json as string);
  const identities = () => ({
    runs: db.query("SELECT id,parent_action_id,json_extract(snapshot_json,'$.rootID') rootID FROM runs ORDER BY id"),
    actions: db.query("SELECT id,run_id,action_key,request_json FROM actions ORDER BY id"),
    links: db.query("SELECT * FROM remote_run_links ORDER BY action_id"),
    frames: db.query("SELECT id,run_id,number,input_json FROM frames ORDER BY id"),
    budgets: db.query("SELECT id,json_extract(snapshot_json,'$.rootActionCount') count,json_extract(snapshot_json,'$.limits') limits FROM runs WHERE id=json_extract(snapshot_json,'$.rootID') ORDER BY id"),
    attempts: db.query("SELECT id,action_id,number,node_id,epoch FROM business_attempts ORDER BY id"),
    executionCounts: db.query("SELECT id,json_extract(snapshot_json,'$.executionCount') count FROM actions ORDER BY id"),
  });
  const before = identities(), middle = run(boundary.middleID), root = run(boundary.rootID), grand = run(boundary.grandID);
  assert.equal(before.runs.length, 3); assert.equal(before.actions.length, 4); assert.equal(before.links.length, 2);
  assert.deepEqual(middle.outcome, { kind: "succeeded", value: "middle-result" }); assert.equal(middle.cancelRequested, false);
  assert.deepEqual(root.cancellation, { source: "client", reason: "later root cancellation", requestedAt: 1000 });
  assert.deepEqual(grand.cancellation, { source: "parent", reason: null, requestedAt: 1000 });
  const partial = action(boundary.partialActionID);
  assert.equal(partial.runID, grand.id); assert.equal(partial.outcome?.kind, "cancelled");
  const pending = db.query("SELECT id FROM actions WHERE run_id=? AND outcome_json IS NULL", [grand.id]);
  assert.equal(pending.length, 1); const pendingID = pending[0]!.id as string;
  const pendingBefore = action(pendingID);
  assert.equal(partial.executionCount + pendingBefore.executionCount, 1);
  assert.equal(db.query("SELECT sequence FROM history WHERE type='cancel.action_cleanup' AND subject_id=?", [partial.id]).length, 1);
  assert.equal(db.query("SELECT sequence FROM history WHERE type='cancel.action_cleanup' AND subject_id=?", [pendingID]).length, 0);
  assert.equal(db.query("SELECT stage FROM work_items WHERE kind='cancel_cleanup' AND subject_id=?", [grand.id])[0]!.stage, "pending");
  const effects = provider.records();
  assert.equal(effects.requests.length, 1); assert.equal(effects.effects.length, 1);
  assert.equal(effects.requests[0]!.key, partial.executionCount ? partial.id : pendingID); assert.equal(effects.requests[0]!.reportedWriter?.pid, boundary.pid);
  await kill(original);
  assert(original.exitCode !== null || original.signalCode !== null);
  const replacement = launch("recover"), recovered = await ready(replacement);
  assert.equal(recovered.phase, "recover"); assert.notEqual(recovered.pid, boundary.pid); assert.notEqual(recovered.pid, process.pid);
  await eventually(() => db.query("SELECT id FROM actions WHERE outcome_json IS NULL").length === 0
    && db.query("SELECT id FROM work_items WHERE kind='cancel_cleanup' AND stage<>'done'").length === 0, "all original cleanup completes after real process death", 10_000);
  assert.deepEqual(identities(), before);
  assert.deepEqual(run(middle.id), middle); assert.deepEqual(run(root.id), root); assert.deepEqual(run(grand.id), grand);
  assert.deepEqual(action(partial.id), partial);
  const cleaned = action(pendingID);
  assert.deepEqual(cleaned.outcome, { kind: "cancelled", reason: null });
  assert.deepEqual(cleaned.cancellation, { source: "parent", reason: null, requestedAt: 1000 });
  assert.equal(cleaned.executionCount, pendingBefore.executionCount); assert.deepEqual(cleaned.latestAttempt, pendingBefore.latestAttempt);
  if (cleaned.executionCount) assert.equal(cleaned.blocked?.code, "RECONCILIATION_REQUIRED");
  assert.equal(db.query("SELECT sequence FROM history WHERE type='cancel.action_cleanup' AND subject_id=?", [partial.id]).length, 1);
  assert.equal(db.query("SELECT sequence FROM history WHERE type='cancel.action_cleanup' AND subject_id=?", [pendingID]).length, 1);
  assert.deepEqual(provider.records(), effects);
  client = await connectHarness({ endpoint: recovered.endpoint, tokenProvider: () => "alice-token" });
  assert.equal((await client.client.getRunByRequestKey({ requestKey: "t14-process-tree" }))!.id, root.id);
  const first = await client.client.requestCancel({ requestKey: "t14-process-cancel", runID: root.id, reason: "later root cancellation" });
  const replay = await client.client.requestCancel({ requestKey: "t14-process-cancel", runID: root.id, reason: "later root cancellation" });
  assert.deepEqual(replay, first);
  await client.client.requestCancel({ requestKey: "t14-process-after-recovery", runID: grand.id, reason: "must not replace first reason" });
  assert.deepEqual((await client.client.getRun({ runID: grand.id })).cancellation, grand.cancellation);
  assert.deepEqual((await client.client.getAction({ actionID: pendingID })).cancellation, cleaned.cancellation);
  // Query round-trips also let the restarted scanner run after it reports done.
  assert.deepEqual(identities(), before); assert.deepEqual(provider.records(), effects);
  t.diagnostic(JSON.stringify({ oldPID: boundary.pid, recoveryPID: recovered.pid, rootID: root.id, middleID: middle.id, grandID: grand.id,
    partialActionID: partial.id, recoveredActionID: pendingID, blockedBatches: boundary.blockedBatches,
    rootCancellation: root.cancellation, grandCancellation: grand.cancellation, middleOutcome: middle.outcome,
    actionCount: before.actions.length, attemptIDs: before.attempts.map(row => row.id), provider: effects }));
});

test("T14 a target claiming after parent cancellation never starts the original child or a replacement", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60_000, assignmentTTLms: 10_000 });
  const childRef = { id: "test.t14-delayed", version: "1" }, credentials = nodeCredentials();
  for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: childRef.id });
  credentials[0]!.grant.operations.push("client.getAction", "client.requestCancel"); f.auth.replace(credentials);
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t14-delayed-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "provider.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let holdClaim = true, heldClaims = 0, driverCalls = 0;
  const prepareClaim = BusinessLeaseService.prototype.prepareClaim;
  t.mock.method(BusinessLeaseService.prototype, "prepareClaim", function(this: BusinessLeaseService,
    request: Parameters<BusinessLeaseService["prepareClaim"]>[0], recheck = false) {
    // Keep input validation online but postpone this node's business acquisition.
    // After the parent barrier commits, restore the unmodified real claim path.
    if (holdClaim && request.kind === "run" && request.nodeID === "node-b") {
      heldClaims++; return { grant: null, writes: [], validBefore: f.clock.now() + 10_000 };
    }
    return prepareClaim.call(this, request, recheck);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null },
      actions: [{ key: "child", kind: "agent", target: childRef, input: null, config: null }], wait: { all: ["child"] } };
  } });
  target.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, advance() {
    driverCalls++;
    return { kind: "dispatch", continuation: { entry: "next", state: null },
      actions: [{ key: "forbidden-effect", kind: "capacity", target: capacityRef, input: "forbidden", config: null }], wait: { all: ["forbidden-effect"] } };
  } });
  target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  await origin.start(); await target.start();
  const root = await client.client.submit({ requestKey: "t14-delayed-target", agent: agentRef, input: null, config: null,
    limits: { maxDepth: 1, maxActions: 2, maxFrames: 2 } });
  const remote = await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [root.runID])[0];
    const value = row && JSON.parse(row.snapshot_json as string) as ActionView;
    return value?.remoteRunID && heldClaims > 0 ? value : false;
  }, "original child created while target business claims are delayed");
  assert.equal(driverCalls, 0); assert.equal(provider.records().requests.length, 0);
  assert.equal(f.observer.query("SELECT id FROM frames WHERE run_id=?", [remote.remoteRunID!]).length, 0);
  const first = await client.client.requestCancel({ requestKey: "t14-delayed-cancel", runID: root.runID, reason: "first parent cause" });
  const claimHighWater = f.observer.query("SELECT COALESCE(MAX(sequence),0) sequence FROM history WHERE type='validation.claimed' AND subject_id='node-b'")[0]!.sequence as number;
  holdClaim = false;
  await eventually(() => f.observer.query("SELECT sequence FROM history WHERE type='validation.claimed' AND subject_id='node-b' AND sequence>? LIMIT 1", [claimHighWater]).length > 0,
    "target makes a real claim after cancellation");
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE json_extract(snapshot_json,'$.outcome.kind')='cancelled'").length === 2
    && f.observer.query("SELECT id FROM work_items WHERE kind='cancel_cleanup' AND stage<>'done'").length === 0, "original parent and child cancel without Driver execution");
  assert.deepEqual(await client.client.requestCancel({ requestKey: "t14-delayed-cancel", runID: root.runID, reason: "first parent cause" }), first);
  await client.client.requestCancel({ requestKey: "t14-delayed-second-cancel", runID: remote.remoteRunID!, reason: "must not replace first cause" });
  const child = await client.client.getRun({ runID: remote.remoteRunID! });
  const cancelledAction = await client.client.getAction({ actionID: remote.id });
  assert.deepEqual(child.cancellation, { source: "parent", reason: "first parent cause", requestedAt: 1000 });
  assert.deepEqual(cancelledAction.cancellation, child.cancellation);
  assert.equal(child.frameCount, 0); assert.equal(child.rootActionCount, 1); assert.equal(driverCalls, 0);
  assert.equal(f.observer.query("SELECT id FROM runs").length, 2); assert.equal(f.observer.query("SELECT id FROM actions").length, 1);
  assert.equal(f.observer.query("SELECT id FROM business_attempts").length, 0);
  const links = f.observer.query("SELECT action_id,child_run_id FROM remote_run_links");
  assert.equal(links.length, 1); assert.equal(links[0]!.action_id, remote.id); assert.equal(links[0]!.child_run_id, remote.remoteRunID);
  assert.equal(provider.records().requests.length, 0); assert.equal(provider.records().effects.length, 0);
  t.diagnostic(JSON.stringify({ rootID: root.runID, actionID: remote.id, childRunID: remote.remoteRunID,
    heldClaims, claimHighWater, driverCalls, providerRequests: 0, cancellation: child.cancellation }));
});
