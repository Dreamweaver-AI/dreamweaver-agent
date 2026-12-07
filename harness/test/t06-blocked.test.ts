import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { connectHarness, type AgentDriver, type Decision } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

const success: Decision = { kind: "complete", outcome: { kind: "succeeded", value: "echo" }, remainingActions: "cancel" };
for (const scenario of ["throw", "illegal", "output", "dispatch"] as const) {
  test(`T06 ${scenario} retains its frame and blocks without fabricating a terminal outcome`, { timeout: 15_000 }, async t => {
    const f = await nodesFixture(t);
    const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    let outputCalls = 0;
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() { outputCalls++; if (scenario === "output") throw new Error("secret: validation failed"); },
      advance() {
        if (scenario === "throw") throw new Error("secret: driver failed");
        if (scenario === "illegal") return { kind: "wrong" } as unknown as Decision;
        if (scenario === "dispatch") return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: { ...agentRef, version: "missing" }, input: "echo", config: null }], wait: { all: ["child"] } };
        return success;
      },
    } satisfies AgentDriver);
    await node.start();
    const receipt = await client.client.submit({ requestKey: scenario, agent: agentRef, input: "echo", config: null });
    const snapshot = await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
      if (!row) return false;
      const view = JSON.parse(row.snapshot_json as string);
      return view.blocked ? view : false;
    }, `${scenario} blocked`);
    const run = await client.client.getRun({ runID: receipt.runID });
    assert.deepEqual(run, snapshot);
    assert.equal(run.lifecycle, "started");
    assert.equal(run.outcome, null);
    assert.equal(run.completedAt, null);
    assert.equal(run.frameCount, 1);
    assert(run.blocked);
    assert.doesNotMatch(JSON.stringify(run.blocked), /secret/);
    const frames = f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]);
    assert.equal(frames.length, 1); assert.equal(frames[0]!.state, "open");
    assert.equal(f.observer.query("SELECT * FROM history WHERE subject_id=? AND type='core.complete'", [receipt.runID]).length, 0);
    assert.equal(outputCalls, scenario === "output" ? 1 : 0);
    if (scenario === "output" || scenario === "dispatch") assert.equal(f.observer.query("SELECT * FROM frame_candidates WHERE frame_id=?", [frames[0]!.id as string]).length, 1);
    if (scenario === "dispatch") {
      assert.equal(run.blocked?.code, "VERSION_UNAVAILABLE");
      assert.equal(run.rootActionCount, 0);
      assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
      assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 0);
      assert.equal(f.observer.query("SELECT * FROM remote_run_links").length, 0);
      assert.equal(f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID]).length, 0);
    }
  });
}

test("T06 missing fixed Agent version blocks and retains the accepted receipt and initial frame", { timeout: 15_000 }, async t => {
  // The initial grant uses a real monotonic deadline even though the coordinator
  // clock is manual. Leave room for a heavily loaded parallel test runner.
  const f = await nodesFixture(t, undefined, { sessionTTLms: 30_000, assignmentTTLms: 10_000 });
  const db = f.track(new DatabaseSync(f.databasePath));
  db.exec("CREATE TRIGGER t06_version_barrier BEFORE UPDATE OF state ON driver_jobs WHEN NEW.state='assigned' BEGIN SELECT RAISE(ABORT,'hold Driver'); END");
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { assert.fail("offline Agent cannot run"); } });
  await node.start();
  const request = { requestKey: "missing-driver", agent: agentRef, input: "echo", config: null };
  const receipt = await client.client.submit(request);
  await eventually(() => f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length === 1 || false, "initial frame");
  await node.stop({ mode: "interrupt", timeoutMs: 500 });
  db.exec("DROP TRIGGER t06_version_barrier");
  f.clock.advance(30_001);
  await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).blocked || false;
  }, "unavailable version blocked");
  const run = await client.client.getRun({ runID: receipt.runID });
  assert.equal(run.blocked?.code, "VERSION_UNAVAILABLE");
  assert.equal(run.outcome, null); assert.equal(run.completedAt, null); assert.equal(run.frameCount, 1);
  assert.equal(f.observer.query("SELECT state FROM frames WHERE run_id=?", [receipt.runID])[0]!.state, "open");
  assert.deepEqual(await client.client.submit(request), receipt);
});

test("T07 missing fixed Agent before start blocks without creating a frame", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t);
  const db = f.track(new DatabaseSync(f.databasePath));
  db.exec("CREATE TRIGGER t07_start_barrier BEFORE INSERT ON frames BEGIN SELECT RAISE(ABORT,'hold start'); END");
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { assert.fail("offline Agent cannot run"); } });
  await node.start();
  const request = { requestKey: "missing-start-owner", agent: agentRef, input: "echo", config: null };
  const receipt = await client.client.submit(request);
  await node.stop({ mode: "interrupt", timeoutMs: 500 });
  db.exec("DROP TRIGGER t07_start_barrier");
  f.clock.advance(30_001);
  await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).blocked || false;
  }, "unavailable start version blocked");
  const run = await client.client.getRun({ runID: receipt.runID });
  assert.equal(run.blocked?.code, "VERSION_UNAVAILABLE");
  assert.equal(run.outcome, null); assert.equal(run.completedAt, null); assert.equal(run.frameCount, 0);
  assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 0);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.start", receipt.runID]).length, 0);
  assert.deepEqual(await client.client.submit(request), receipt);
});
