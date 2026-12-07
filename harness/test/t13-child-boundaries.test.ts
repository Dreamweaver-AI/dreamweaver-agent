import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { createReportService } from "../src/execution/reports.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

const childRef = { id: "test.child", version: "1" };
for (const mode of ["failed", "blocked", "cancelled", "depth", "actions", "frames"] as const) {
  test(`T13 child ${mode} preserves remote outcome and root limits`, { timeout: 15_000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const credentials = nodeCredentials();
    for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: childRef.id });
    credentials[0]!.grant.operations.push("client.getAction", "client.requestCancel"); f.auth.replace(credentials);
    const a = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const b = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const origin = a.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    const target = b.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    let release!: () => void, calls = 0, executeCalls = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
      executeCalls++; return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
    } }, { create() { return {}; } });
    target.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, async advance(input) {
      calls++;
      if (mode === "blocked") throw new Error("child driver blocked");
      if (mode === "cancelled") { await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" }; }
      if (mode === "failed") return { kind: "complete", outcome: { kind: "failed", error: { code: "CHILD_FAILED", message: "child failure", details: null } }, remainingActions: "cancel" };
      if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [mode === "depth"
        ? { key: "nested", kind: "agent", target: childRef, input: null, config: null }
        : { key: "effect", kind: "capacity", target: capacityRef, input: "child effect", config: null }], wait: { all: [mode === "depth" ? "nested" : "effect"] } };
      return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
      if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "child", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: null, config: null }], wait: { all: ["child"] } };
      assert.equal(input.wake.kind, "results"); return { kind: "complete", outcome: input.wake.facts[0]!.outcome, remainingActions: "cancel" };
    } });
    try {
      await target.start(); await origin.start();
      const submitted = await client.client.submit({ requestKey: `t13-${mode}`, agent: agentRef, input: null, config: null,
        limits: { maxDepth: 1, maxActions: mode === "actions" ? 1 : 2, maxFrames: mode === "frames" ? 1 : 2 } });
      const action = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [submitted.runID])[0]; const value = row && JSON.parse(row.snapshot_json as string); return value?.remoteRunID ? value : false; }, "unique child Run mapping");
      const childID = action.remoteRunID as string;
      if (mode === "cancelled") {
        await eventually(() => calls === 1, "child Driver in flight");
        await client.client.requestCancel({ requestKey: "t13-cancel-child", runID: childID, reason: "stop" });
        release();
      }
      if (mode === "failed" || mode === "cancelled") {
        const parent = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [submitted.runID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome ? run : false; }, "parent consumes child terminal result");
        assert.equal(parent.outcome.kind, mode); const child = await client.client.getRun({ runID: childID });
        assert.deepEqual(parent.outcome, child.outcome);
        assert.deepEqual((await client.client.getAction({ actionID: action.id })).outcome, child.outcome);
        const reports = createReportService(f.observer, { clock: f.clock, pollMs: 1, prepareTimeoutMs: 1000, retryAfterMs: 1, authorizePrincipal() {}, authorizeWorker() {}, authorizeOperator() {}, canDispatchRun: () => true });
        try {
          const first = reports.acceptTrustedRemote({ actionID: action.id, childRunID: childID });
          assert.deepEqual(reports.acceptTrustedRemote({ actionID: action.id, childRunID: childID }), first);
          assert.throws(() => reports.acceptTrustedRemote({ actionID: action.id, childRunID: "forged" }));
          assert.equal(f.observer.query("SELECT id FROM action_observations WHERE source='remote' AND source_id=?", [childID]).length, 1);
        } finally { reports.close(); }
      } else {
        const child = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [childID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.blocked ? run : false; }, "child block is queryable");
        const queried = await client.client.getRun({ runID: childID }); assert.deepEqual(queried.blocked, child.blocked);
        const parentAction = await client.client.getAction({ actionID: action.id }); assert.equal(parentAction.outcome, null);
        assert.equal((await client.client.getRun({ runID: submitted.runID })).outcome, null);
        if (mode !== "blocked") assert.equal(child.blocked.code, "LIMIT_EXCEEDED");
        if (mode === "depth" || mode === "actions") {
          assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [childID]).length, 0); assert.equal(executeCalls, 0);
          assert.equal(f.observer.query("SELECT id FROM runs").length, 2);
        }
        if (mode === "frames") { assert.equal(child.frameCount, 1); assert.equal(executeCalls, 1); }
      }
    } finally { release(); }
  });
}
