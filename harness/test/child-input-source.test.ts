import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, readRunSnapshot, type CommitBatch } from "../src/persistence/index.js";
import { harnessError } from "../src/contract/index.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["normal", "cancel", "inline", "restart-active"] as const) test(`child Run reuses fixed parent input / ${mode}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 }, mode === "normal" ? { enableBoundReportTransfer: true } : undefined);
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory", "client.requestCancel", "client.getCommand"); f.auth.replace(credentials);
  const input = { text: "x".repeat(mode === "inline" ? 10 : 90000) }, config = { setting: "c".repeat(mode === "inline" ? 10 : 20000) };
  const result = "r".repeat(mode === "inline" ? 10 : 20000);
  let release!: () => void, calls = 0, childFrames = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(release);
  const commit = SQLiteStore.prototype.commit, failures = new Map<string, string>(), exec = DatabaseSync.prototype.exec;
  let childID: string | undefined, held = false, restarted = false, armed: string | null = null;
  const injected = new Set<string>();
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "COMMIT" && armed) { injected.add(armed); armed = null; throw new Error("Core commit confirmation lost"); }
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (mode === "restart-active" && !restarted && batch.kind === "driver.reported" && f.observer.query("SELECT f.id FROM frames f JOIN runs r ON r.id=f.run_id WHERE f.id=? AND r.parent_action_id IS NOT NULL", [batch.subjectID])[0]) {
      held = true; throw harnessError("REVISION_CONFLICT", "Hold child Driver report for restart");
    }
    if (mode === "normal") {
      const childStart = batch.kind === "core.start" && f.observer.query("SELECT id FROM runs WHERE id=? AND parent_action_id IS NOT NULL", [batch.subjectID])[0];
      const parentDispatch = batch.kind === "core.suspend" && f.observer.query("SELECT id FROM runs WHERE id=? AND parent_action_id IS NULL", [batch.subjectID])[0];
      const tag = childStart ? "child-start" : parentDispatch ? "parent-dispatch" : null;
      if (tag && !injected.has(tag)) armed = tag;
    }
    const restore = setWholeJsonLimitForTest(131072);
    try { return commit.call(this, batch); } catch(error) { failures.set(batch.kind, String(error)); throw error; } finally { restore(); }
  });
  let worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  let client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  function makeNode(session: typeof worker) {
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [] });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { calls++; if (mode === "cancel") await gate; return { payload: { kind: "succeeded", value: true }, evidence: { received: true }, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(frame) {
    if (frame.run.parentActionID) {
      childFrames++; assert.deepEqual(frame.run.input, input); assert.deepEqual(frame.run.config, config);
      if (frame.wake.kind === "start") return { kind: "dispatch", actions: [{ key: "work", kind: "capacity", target: capacityRef, input: null, config: null }], continuation: { entry: "next", state: null }, wait: { all: ["work"] } };
      return { kind: "complete", outcome: { kind: "succeeded", value: result }, remainingActions: "cancel" };
    }
    if (frame.wake.kind === "start") return { kind: "dispatch", actions: [{ key: "child", kind: "agent", target: agentRef, input, config }], continuation: { entry: "next", state: null }, wait: { all: ["child"] } };
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  return node;
  }
  await makeNode(worker).start(); const root = await client.client.submit({ requestKey: mode, agent: agentRef, input: null, config: null });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE parent_action_id IS NOT NULL")[0], "child accepted", 4000).catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], injected: [...injected], recovery: f.inspectRecovery(), work: f.observer.query("SELECT kind,stage FROM work_items"), jobs: f.observer.query("SELECT state FROM driver_jobs") })); throw error; });
  const child = f.observer.query("SELECT id,snapshot_json FROM runs WHERE parent_action_id IS NOT NULL")[0]!;
  childID = child.id as string;
  assert.ok(Buffer.byteLength(child.snapshot_json as string) < 4096, "child snapshot must not re-inline parent Action input");
  if (mode === "restart-active") {
    await eventually(() => held, "active child report held", 3000);
    await worker.close(); await f.restart(); restarted = true;
    worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    await makeNode(worker).start();
  }
  await eventually(() => calls === 1, "child capacity executed", 4000).catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], recovery: f.inspectRecovery(), work: f.observer.query("SELECT kind,stage FROM work_items") })); throw error; });
  if (mode === "cancel") { await client.client.requestCancel({ requestKey: "cancel-child", runID: child.id as string, reason: "test" }); release(); }
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [root.runID])[0], "root completed", 5000).catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], recovery: f.inspectRecovery(), work: f.observer.query("SELECT kind,stage FROM work_items") })); throw error; });
  const view = await client.client.getRun({ runID: child.id as string });
  assert.deepEqual(view.input, input); assert.deepEqual(view.config, config); assert.equal(view.outcome?.kind, mode === "cancel" ? "cancelled" : "succeeded");
  assert.equal(calls, 1); assert.equal(childFrames, mode === "cancel" ? 1 : mode === "restart-active" ? 3 : 2);
  if (mode === "normal") assert.deepEqual([...injected].sort(), ["child-start", "parent-dispatch"]);
  if (mode === "restart-active") assert.ok(f.observer.query("SELECT operation_id FROM history WHERE type='core.recovery_suspend' AND subject_id=?", [childID!]).length > 0);
  const stored = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [childID!])[0]!.snapshot_json as string);
  if (mode !== "inline") {
    assert.throws(() => readRunSnapshot(f.observer, { ...stored, inputSource: { ...stored.inputSource, actionID: "different-action" } }), /Invalid child Run input source/);
    const acceptedRow = f.observer.query("SELECT data_json FROM history WHERE type='run.accepted' AND subject_id=?", [childID!])[0]!;
    assert.ok(Buffer.byteLength(acceptedRow.data_json as string) < 2048);
    assert.equal(f.observer.query("SELECT id FROM value_manifests WHERE id LIKE 'action-input:%'").length, 1, "child does not stage another copy of its input");
    for (const row of f.observer.query("SELECT request_json FROM history WHERE type IN ('core.start','core.resume','driver.reported','finalize.reported') AND (subject_id=? OR subject_id IN (SELECT id FROM frames WHERE run_id=?))", [childID!, childID!]))
      assert.ok(Buffer.byteLength(row.request_json as string) < 8192, "child frame and report receipts retain source metadata");
    const claims = f.observer.query("SELECT result_json FROM history WHERE type='validation.claimed' AND json_extract(result_json,'$.assignment.assignment.runID')=?", [childID!]);
    assert.ok(claims.length >= 2);
    for (const row of claims) assert.ok(Buffer.byteLength(row.result_json as string) < 8192);
  }
  if (mode === "cancel") {
    const command = await client.client.getCommand({ requestKey: "cancel-child" });
    assert.ok(command); assert.deepEqual((command.result as unknown as { input: unknown }).input, input);
    assert.ok(Buffer.byteLength(f.observer.query("SELECT result_json FROM commands WHERE request_key='cancel-child'")[0]!.result_json as string) < 4096);
  }
  const history = await client.client.getHistory({ subject: { kind: "run", runID: child.id as string }, limit: 100 });
  const accepted = history.items.find(event => event.type === "run.accepted")!.data as Record<string, unknown>;
  assert.deepEqual(accepted.input, input); assert.deepEqual(accepted.config, config);
  for (const row of f.observer.query("SELECT input_json FROM frames WHERE run_id=?", [child.id as string])) assert.ok(Buffer.byteLength(row.input_json as string) < 4096, "child frames retain source metadata");
  assert.ok(Buffer.byteLength(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [child.id as string])[0]!.snapshot_json as string) < 4096);
  await worker.close(); await f.restart();
  const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual(await reopened.client.getRun({ runID: child.id as string }), view);
});
