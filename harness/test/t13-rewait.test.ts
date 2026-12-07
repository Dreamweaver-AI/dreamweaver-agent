import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T13 timeout re-wait reuses the unique child and root budget", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const childRef = { id: agentRef.id, version: "2" };
  const request = { key: "child", kind: "agent" as const, target: childRef, input: "fixed", config: null };
  let release!: () => void, childCalls = 0, parentCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const a = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const b = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const parent = a.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const child = b.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  parent.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    parentCalls++;
    if (input.wake.kind !== "results") return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [request], wait: { all: ["child"], timeoutMs: 10 } };
    return { kind: "complete", outcome: input.wake.facts[0]!.outcome, remainingActions: "cancel" };
  } });
  child.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, async advance() { childCalls++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "child" }, remainingActions: "cancel" }; } });
  try {
    await child.start(); await parent.start();
    const receipt = await client.client.submit({ requestKey: "t13-rewait", agent: agentRef, input: null, config: null, limits: { maxActions: 1 } });
    const actionRow = await eventually(() => f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID])[0], "first child Action");
    const action = JSON.parse(actionRow.snapshot_json as string);
    await eventually(() => childCalls === 1, "child Driver held");
    f.clock.advance(10);
    await eventually(() => f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID]).length === 2, "second wait after timeout");
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM runs WHERE parent_action_id=?", [action.id]).length, 1);
    assert.equal((await client.client.getRun({ runID: receipt.runID })).rootActionCount, 1);
    assert.equal(JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]!.snapshot_json as string).remoteRunID, action.remoteRunID);
    release();
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return !!(row && JSON.parse(row.snapshot_json as string).outcome); }, "parent completes after old Action result");
    assert.equal(childCalls, 1); assert.equal(parentCalls, 3);
    assert.equal(f.observer.query("SELECT * FROM facts WHERE action_id=?", [action.id]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [action.id]).length, 1);
  } finally { release(); }
});
