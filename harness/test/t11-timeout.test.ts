import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type AdvanceInput, type CapacityDefinition, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const variant of ["rewait", "reuse", "stale-fact", "frame-fact-bypass"] as const) test(`T11 timeout preserves fixed facts and ${variant === "reuse" ? "reuses the original Action key" : variant === "stale-fact" ? "retries a changed fact snapshot" : "rewaits the pending key"}`, { timeout: 20000 }, async t => {
  const reuse = variant === "reuse";
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20_000, assignmentTTLms: 5_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction"); f.auth.replace(credentials);
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t11-timeout-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseSecond!: () => void, releaseFrame!: () => void, secondWaiting = false, rewrites = 0;
  let injectStale = false, secondActionID = "", staleReads = 0, rejectedSuspendID = "", targetFrameID = "", guardRejected = false;
  const suspensions: CommitBatch[] = [], originalCommit = SQLiteStore.prototype.commit, originalQuery = SQLiteStore.prototype.query;
  t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
    const rows = originalQuery.call(this, sql, params);
    if (injectStale && sql === "SELECT id,action_id,outcome_json,outcome_projection_id FROM facts WHERE action_id=? AND run_id=?" && params[0] === secondActionID) { injectStale = false; staleReads++; return []; }
    return rows;
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (variant === "frame-fact-bypass" && targetFrameID && input.kind === "core.suspend" && input.frameFactSnapshot?.frameID === targetFrameID && !guardRejected) {
      const fact = originalQuery.call(this, "SELECT id FROM facts WHERE action_id=?", [secondActionID])[0]!;
      originalCommit.call(this, { operationID: "test-frame-fact-injection", kind: "test.injection", subjectID: input.subjectID, request: null, evidence: null, result: null, writes: [{ sql: "INSERT INTO frame_facts(frame_id,fact_id,run_id) VALUES(?,?,?)", params: [targetFrameID, fact.id as string, input.subjectID], expectChanges: 1 }] });
      assert.throws(() => originalCommit.call(this, input));
      assert.equal(this.getCommit(input.operationID), null);
      assert.equal(originalQuery.call(this, "SELECT winner FROM waits WHERE run_id=?", [input.subjectID]).length, 1);
      guardRejected = true;
      // Isolated negative control: execute the exact batch with the actual frame-fact guard removed.
      const { frameFactSnapshot: _removed, ...unguarded } = input;
      const receipt = originalCommit.call(this, unguarded);
      suspensions.push(unguarded);
      return receipt;
    }
    try {
      const receipt = originalCommit.call(this, input);
      if (input.kind === "core.suspend") suspensions.push(input);
      return receipt;
    } catch (error) {
      if (variant === "stale-fact" && staleReads && input.kind === "core.suspend") rejectedSuspendID = input.operationID;
      throw error;
    }
  });
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; }), frameGate = new Promise<void>(resolve => { releaseFrame = resolve; });
  const frames: AdvanceInput[] = [];
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    if (input === "two") { secondWaiting = true; await secondGate; }
    await context.saveCheckpoint({ completed: input });
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: { provider: "controlled" }, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionC = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const policyRef = { id: "test.policy", version: "1" };
  const policy: HostPolicy = { ref: policyRef, rewrite(request) { rewrites++; return request; }, authorize() { return true; } };
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: { fixed: true } }] });
  const target1 = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const target2 = sessionC.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  origin.registerPolicy(policy); target1.registerPolicy(policy); target2.registerPolicy(policy);
  target1.registerCapacity(definition, { create() { return {}; } }); target2.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    frames.push(structuredClone(input));
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "after-timeout", state: null }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"], timeoutMs: 500 } };
    if (input.wake.kind === "timeout") {
      await frameGate;
      return { kind: "dispatch", continuation: { entry: "after-rest", state: null }, actions: reuse ? [{ key: "one", kind: "capacity", target: capacityRef, input: "one", config: null }] : [], wait: { all: reuse ? ["one", ...input.wake.pendingActionKeys] : input.wake.pendingActionKeys } };
    }
    return { kind: "complete", outcome: { kind: "succeeded", value: input.wake.facts.map(fact => fact.actionKey) }, remainingActions: "cancel" };
  } });
  try {
    await target1.start(); await target2.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "timeout-partial", agent: agentRef, input: "input", config: null, limits: { maxFrames: 3 } });
    const wait = await eventually(() => {
      const row = f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID])[0];
      return row && secondWaiting && f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length === 1 ? row : false;
    }, "one result and one in-flight Capacity", 10_000);
    const originalActions = f.observer.query("SELECT id,action_key,request_json FROM actions WHERE run_id=? ORDER BY action_key", [receipt.runID]);
    secondActionID = originalActions.find(action => action.action_key === "two")!.id as string;
    assert.equal(wait.winner, null); assert.equal(provider.records().requests.length, 1);
    f.clock.advance((wait.deadline_at as number) - f.clock.now());
    await eventually(() => frames.length === 2 && frames[1]!.wake.kind === "timeout", "timeout frame evaluating");
    const wake = frames[1]!.wake;
    assert.equal(wake.kind, "timeout");
    if (wake.kind === "timeout") { assert.deepEqual(wake.facts.map(fact => fact.actionKey), ["one"]); assert.deepEqual(wake.pendingActionKeys, ["two"]); }
    assert.equal(f.observer.query("SELECT winner FROM waits WHERE id=?", [wait.id as string])[0]!.winner, "timeout");
    releaseSecond();
    await eventually(() => f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length === 2, "late second fact committed during Driver evaluation");
    const secondFrame = f.observer.query("SELECT * FROM frames WHERE run_id=? AND number=?", [receipt.runID, 2])[0]!;
    assert.deepEqual(JSON.parse(secondFrame.input_json as string), frames[1]);
    if (variant === "stale-fact") injectStale = true;
    if (variant === "frame-fact-bypass") targetFrameID = secondFrame.id as string;
    releaseFrame();
    await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
      return row && JSON.parse(row.snapshot_json as string).lifecycle === "completed" || false;
    }, "rewait completes");
    const assertFrameFactsFixed = () => assert.equal(f.observer.query("SELECT * FROM frame_facts WHERE frame_id=?", [secondFrame.id as string]).length, 1);
    if (variant === "frame-fact-bypass") { assert(guardRejected); assert.throws(assertFrameFactsFixed); }
    else assertFrameFactsFixed();
    assert.equal(frames.length, 3); assert.equal(frames[2]!.wake.kind, "results");
    if (frames[2]!.wake.kind === "results") assert.deepEqual(frames[2]!.wake.facts.map(fact => fact.actionKey), reuse ? ["one", "two"] : ["two"]);
    const waits = f.observer.query("SELECT * FROM waits WHERE run_id=? ORDER BY rowid", [receipt.runID]);
    assert.equal(waits.length, 2); assert.equal(waits[0]!.winner, "timeout"); assert.equal(waits[1]!.winner, "results");
    assert.equal(suspensions.length, 2);
    const newWait = suspensions[1]!;
    const request = newWait.request as { initialWake?: { kind: string; facts: unknown[] } };
    assert.equal(request.initialWake?.kind, "results");
    assert.equal(request.initialWake?.facts.length, reuse ? 2 : 1);
    assert.equal(newWait.factSnapshot?.length, reuse ? 2 : 1);
    assert(newWait.factSnapshot?.every(item => item.factID !== null));
    assert(newWait.writes.some(item => item.sql.startsWith("INSERT INTO waits") && item.params[5] === "results"));
    if (variant === "stale-fact") {
      assert.equal(staleReads, 1); assert(rejectedSuspendID);
      assert.equal(f.observer.getCommit(rejectedSuspendID), null);
    }
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 2);
    assert.deepEqual(f.observer.query("SELECT id,action_key,request_json FROM actions WHERE run_id=? ORDER BY action_key", [receipt.runID]), originalActions);
    assert.equal(rewrites, 2);
    assert.equal(provider.records().requests.length, 2); assert.equal(provider.records().effects.length, 2);
  } finally { releaseSecond(); releaseFrame(); }
});
