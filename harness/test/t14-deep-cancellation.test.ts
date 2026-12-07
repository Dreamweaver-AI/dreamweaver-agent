import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import type { ActionView, RunView } from "../src/contract/index.js";
import { createRunService } from "../src/execution/run.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { ManualClock } from "./fixtures/control.js";
import { batch, write } from "./fixtures/storage.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T14 cancellation propagates through three Runs and retries an interrupted cleanup batch", { timeout: 20_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const nested = { id: "test.nested", version: "1" };
  const credentials = nodeCredentials();
  for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: nested.id });
  credentials[0]!.grant.operations.push("client.getAction", "client.requestCancel"); f.auth.replace(credentials);
  const dir = mkdtempSync(join(tmpdir(), "t14-provider-"));
  const provider = new ExternalEffectStore(join(dir, "effects.sqlite"));
  const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(dir, { recursive: true, force: true }); });
  let release!: () => void, calls = 0, interrupted = 0, failOnce = true;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (failOnce && batch.kind === "cancel.action_cleanup") {
      failOnce = false; interrupted++;
      throw harnessError("REVISION_CONFLICT", "injected cleanup interruption");
    }
    return commit.call(this, batch);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 3, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    calls++; await gate;
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: nested, input: 1, config: null }], wait: { all: ["child"] } };
  } });
  node.registerAgent({ ref: nested, validateInput() {}, validateOutput() {}, advance(input) {
    const depth = input.run.input as number;
    const action = depth === 1
      ? { key: "child", kind: "agent" as const, target: nested, input: 2, config: null }
      : { key: "effect", kind: "capacity" as const, target: capacityRef, input: "effect", config: null };
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [action], wait: { all: [action.key] } };
  } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "deep", agent: agentRef, input: null, config: null });
    const child = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0]; const action = row && JSON.parse(row.snapshot_json as string); return action?.remoteRunID ? action : false; }, "child mapping");
    const grand = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [child.remoteRunID])[0]; const action = row && JSON.parse(row.snapshot_json as string); return action?.remoteRunID ? action : false; }, "grandchild mapping");
    await eventually(() => calls === 1, "grandchild Capacity in flight");
    assert.equal(provider.records().requests.length, 0);
    const first = await client.client.requestCancel({ requestKey: "cancel-deep", runID: receipt.runID, reason: "first" });
    const replay = await client.client.requestCancel({ requestKey: "cancel-deep", runID: receipt.runID, reason: "first" });
    assert.deepEqual(replay, first);
    await client.client.requestCancel({ requestKey: "cancel-again", runID: receipt.runID, reason: "later" });
    await eventually(() => {
      const runs = [receipt.runID, child.remoteRunID, grand.remoteRunID].map(id => JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [id])[0]!.snapshot_json as string));
      const pending = f.observer.query("SELECT id FROM actions WHERE outcome_json IS NULL");
      return runs.every(run => run.outcome?.kind === "cancelled") && pending.length === 0;
    }, "all three Runs and Actions cleaned");
    assert.equal(interrupted, 1);
    const runs = [receipt.runID, child.remoteRunID, grand.remoteRunID].map(id => JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [id])[0]!.snapshot_json as string));
    assert.deepEqual(runs.map(run => run.cancellation.reason), ["first", "first", "first"]);
    assert.deepEqual(runs.map(run => run.cancellation.source), ["client", "parent", "parent"]);
    assert.equal(f.observer.query("SELECT * FROM remote_run_links").length, 2);
    assert.equal(f.observer.query("SELECT * FROM work_items WHERE kind='cancel_cleanup' AND stage='done'").length, 3);
    assert.equal(provider.records().requests.length, 0);
    release();
    await eventually(() => provider.records().requests.length === 1, "in-flight request completes late");
    assert.equal(calls, 1);
  } finally { release(); }
});

test("T14 a completed intermediate Run retains its result while its registered descendant cleanup resumes", { timeout: 20_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const nested = { id: "test.completed-middle", version: "1" };
  const credentials = nodeCredentials();
  for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: nested.id });
  credentials[0]!.grant.operations.push("client.getAction", "client.requestCancel"); f.auth.replace(credentials);
  let releaseMiddle!: () => void, releaseRoot!: () => void, releaseEffect!: () => void;
  const middleGate = new Promise<void>(resolve => { releaseMiddle = resolve; });
  const rootGate = new Promise<void>(resolve => { releaseRoot = resolve; });
  const effectGate = new Promise<void>(resolve => { releaseEffect = resolve; });
  let middleActionID = "", holdCleanup = true, rejected = 0, calls = 0;
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (holdCleanup && batch.kind === "cancel.action_cleanup" && batch.subjectID === middleActionID) {
      rejected++; throw harnessError("REVISION_CONFLICT", "injected cleanup interruption");
    }
    return commit.call(this, batch);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 3, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
    calls++; await effectGate; return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: nested, input: 1, config: null }], wait: { all: ["child"] } };
    await rootGate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" };
  } });
  node.registerAgent({ ref: nested, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.run.input === 1 && input.wake.kind !== "start") {
      await middleGate; return { kind: "complete", outcome: { kind: "succeeded", value: "middle-result" }, remainingActions: "cancel" };
    }
    const action = input.run.input === 1
      ? { key: "child", kind: "agent" as const, target: nested, input: 2, config: null }
      : { key: "effect", kind: "capacity" as const, target: capacityRef, input: "effect", config: null };
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [action], wait: { all: [action.key], ...(input.run.input === 1 ? { timeoutMs: 0 } : {}) } };
  } });
  try {
    await node.start();
    const root = await client.client.submit({ requestKey: "terminal-middle", agent: agentRef, input: null, config: null });
    const child = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [root.runID])[0]; const action = row && JSON.parse(row.snapshot_json as string); return action?.remoteRunID ? action : false; }, "middle mapping");
    const grand = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [child.remoteRunID])[0]; const action = row && JSON.parse(row.snapshot_json as string); return action?.remoteRunID ? action : false; }, "grandchild mapping");
    middleActionID = grand.id;
    releaseMiddle();
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [child.remoteRunID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome?.kind === "succeeded" && rejected > 0; }, "completed middle and interrupted cleanup");
    await client.client.requestCancel({ requestKey: "cancel-after-middle", runID: root.runID, reason: "root stop" });
    holdCleanup = false;
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [grand.remoteRunID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome?.kind === "cancelled"; }, "registered descendant cleanup resumes");
    const middle = await client.client.getRun({ runID: child.remoteRunID });
    assert.deepEqual(middle.outcome, { kind: "succeeded", value: "middle-result" });
    assert.equal(middle.cancelRequested, false);
    const descendant = await client.client.getRun({ runID: grand.remoteRunID });
    assert.deepEqual(descendant.cancellation, { source: "parent", reason: null, requestedAt: 1000 });
    assert.equal(f.observer.query("SELECT * FROM remote_run_links").length, 2);
    assert.ok(calls <= 1);
  } finally { holdCleanup = false; releaseMiddle(); releaseRoot(); releaseEffect(); }
});

test("T14 cleanup scans past the first page while earlier batches still have work", async t => {
  const dir = mkdtempSync(join(tmpdir(), "t14-cleanup-pages-"));
  const clock = new ManualClock(1000);
  const store = new SQLiteStore(join(dir, "db.sqlite"), { clock });
  const runs = createRunService(store, { clock, pollMs: 1, prepareTimeoutMs: 1000, retryAfterMs: 1,
    maxFrameBytes: 1_000_000, maxValueBytes: 100_000, maxResponseBytes: 4_194_304, authorizePrincipal() {}, authorizeWorker() {} });
  t.after(() => { runs.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const limits = { maxDepth: 4, maxActions: 100, maxFrames: 4, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null };
  const cancellation = { source: "client" as const, reason: "stop", requestedAt: 1000 };
  for (let i = 0; i < 17; i++) {
    const id = `r${String(i).padStart(2, "0")}`;
    const run: RunView = { id, rootID: id, parentActionID: null, revision: 0, agent: agentRef, input: null, config: null,
      lifecycle: "completed", continuation: { entry: "next", state: null }, wait: null, outcome: { kind: "cancelled", reason: "stop" },
      cancelRequested: true, cancellation, blocked: null, limits, rootActionCount: 2, frameCount: 1, createdAt: 1000, updatedAt: 1000, completedAt: 1000 };
    const writes = [write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json) VALUES(?,?,?,?,?)", [id, "alice", 0, 1, { json: run as never }]),
      write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", [`barrier-${id}`, "run", id, null, { json: cancellation }]),
      write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", [JSON.stringify(["cancel.cleanup", id]), "cancel_cleanup", id, "pending", 0, 1000, { json: { runID: id } }, null])];
    for (let j = 0; j < 2; j++) {
      const actionID = `${id}-a${j}`;
      const original = { key: actionID, kind: "capacity" as const, target: capacityRef, input: null, config: null };
      const action: ActionView = { id: actionID, runID: id, revision: 0, original, request: { ...original, policies: [] }, status: "accepted", latestAttempt: null,
        executionCount: 0, checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null, cancelRequested: false, cancellation: null,
        blocked: null, recheckRequested: false, remoteRunID: null, latestObservation: null, createdAt: 1000, updatedAt: 1000, settledAt: null };
      writes.push(write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", [actionID, id, actionID, 0, 0, { json: action.request as never }, null, { json: action as never }]));
    }
    store.commit(batch(`fixture-${id}`, writes));
  }
  runs.start();
  await eventually(() => store.query("SELECT id FROM work_items WHERE kind='cancel_cleanup' AND stage='pending'").length === 0, "all cleanup pages complete");
  const later = store.query("SELECT sequence FROM history WHERE type='cancel.action_cleanup' AND subject_id=?", ["r16-a0"])[0]!.sequence as number;
  const firstSecondBatch = store.query("SELECT sequence FROM history WHERE type='cancel.action_cleanup' AND subject_id=?", ["r00-a1"])[0]!.sequence as number;
  assert.ok(later < firstSecondBatch, "later cleanup gets a turn before earlier tasks consume another batch");
});
