import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T13 concurrent children compete for the shared root Action budget", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const childRef = { id: agentRef.id, version: "2" };
  let release!: () => void, arrivals = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const a = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const b = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const c = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const parent = a.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const child = b.createNode({ nodeID: "node-b", concurrency: { runs: 2, actions: 1 } });
  const child2 = c.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  parent.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: ["one", "two"].map(key => ({ key, kind: "agent" as const, target: childRef, input: key, config: null })), wait: { all: ["one", "two"] } };
  } });
  const childDriver = { ref: childRef, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.wake.kind === "start") {
      arrivals++; await gate;
      return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: input.run.input, config: null }], wait: { all: ["effect"] } };
    }
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } } satisfies import("@dreamweaver_ai/agent/harness").AgentDriver;
  child.registerAgent(childDriver); child2.registerAgent(childDriver);
  child.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) { return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  try {
    await child.start(); await child2.start(); await parent.start();
    const receipt = await client.client.submit({ requestKey: "t13-concurrent-budget", agent: agentRef, input: null, config: null, limits: { maxActions: 3 } });
    await eventually(() => arrivals === 2, "both child Drivers reach barrier");
    release();
    await eventually(() => {
      const children = f.observer.query("SELECT snapshot_json FROM runs WHERE parent_action_id IS NOT NULL").map(row => JSON.parse(row.snapshot_json as string));
      return children.length === 2 && children.some(run => run.blocked?.code === "LIMIT_EXCEEDED") && f.observer.query("SELECT id FROM actions WHERE run_id<>?", [receipt.runID]).length === 1;
    }, "one child consumes the last root action and the other blocks");
    assert.equal((await client.client.getRun({ runID: receipt.runID })).rootActionCount, 3);
    assert.equal(f.observer.query("SELECT id FROM actions").length, 3);
    const children = f.observer.query("SELECT snapshot_json FROM runs WHERE parent_action_id IS NOT NULL").map(row => JSON.parse(row.snapshot_json as string));
    assert.equal(children.filter(run => run.blocked?.code === "LIMIT_EXCEEDED").length, 1);
  } finally { release(); }
});
