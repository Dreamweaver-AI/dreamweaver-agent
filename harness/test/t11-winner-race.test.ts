import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const first of ["timeout", "results"] as const) test(`T11 ${first} wins the results/timeout race exactly once`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20_000, assignmentTTLms: 5_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t11-race-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseSecond!: () => void, secondWaiting = false, secondID = "", deadline = 0, injected = false;
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (first === "results" && input.kind === "report.observed" && input.subjectID === secondID && !injected) {
      injected = true; f.clock.advance(deadline - f.clock.now());
    }
    return originalCommit.call(this, input);
  });
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    if (input === "two") { secondID = context.actionID; secondWaiting = true; await secondGate; }
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: { provider: "controlled" }, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionC = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target1 = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const target2 = sessionC.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  target1.registerCapacity(definition, { create() { return {}; } }); target2.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    assert.equal(input.wake.kind, "start");
    return { kind: "dispatch", continuation: { entry: "after", state: null }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"], timeoutMs: 500 } };
  } });
  try {
    await target1.start(); await target2.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: `winner-${first}`, agent: agentRef, input: "input", config: null });
    const wait = await eventually(() => {
      const row = f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID])[0];
      return row && secondWaiting && f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length === 1 ? row : false;
    }, "partial results before race", 10_000);
    deadline = wait.deadline_at as number;
    await origin.stop({ mode: "interrupt", timeoutMs: 500 });
    if (first === "timeout") {
      f.clock.advance(deadline - f.clock.now());
      await eventually(() => f.observer.query("SELECT winner FROM waits WHERE id=?", [wait.id as string])[0]?.winner === "timeout", "timeout winner committed first");
    }
    releaseSecond();
    await eventually(() => f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length === 2, "both actual outcomes retained");
    const persisted = f.observer.query("SELECT * FROM waits WHERE id=?", [wait.id as string])[0]!;
    assert.equal(persisted.winner, first);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=? AND operation_id IS NULL", ["wait.resolved", receipt.runID]).length, 1);
    if (first === "results") assert.equal(injected, true);
    assert.equal(provider.records().requests.length, 2); assert.equal(provider.records().effects.length, 2);
  } finally { releaseSecond(); }
});
