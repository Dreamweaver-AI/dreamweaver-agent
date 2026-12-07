import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { SQLiteStore, ValueStore, readFixedActionRequest, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["normal", "cancel", "before-commit", "inline"] as const) test(`large Action requests retain one immutable source / ${mode}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory", "client.requestCancel"); f.auth.replace(credentials);
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false, calls = 0, drivers = 0, rewrites = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(release);
  const failures = new Map<string, string>();
  let preCommit: { actions: number; sealed: number; published: number } | undefined;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    const fail = sql === "COMMIT" && armed; if (fail) { armed = false; injected = true; }
    if (fail && mode === "before-commit") {
      preCommit = { actions: f.observer.query("SELECT id FROM actions").length,
        sealed: f.observer.query("SELECT s.value_id FROM action_request_staging s JOIN value_manifests m ON m.id=s.value_id WHERE m.state='sealed'").length,
        published: f.observer.query("SELECT v.value_id FROM value_references v JOIN action_request_staging s ON s.value_id=v.value_id").length };
      throw new Error("dispatch COMMIT not sent");
    }
    exec.call(this, sql); if (fail) throw new Error("dispatch confirmation lost");
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind === "core.suspend" && !injected) armed = true;
    const restore = setWholeJsonLimitForTest(131072);
    try { return commit.call(this, batch); } catch (error) { failures.set(batch.kind, String(error)); throw error; } finally { restore(); }
  });
  const input = { text: "x".repeat(mode === "inline" ? 10 : 90000) }, config = { setting: "c".repeat(mode === "inline" ? 10 : 20000) };
  const action = { key: "large", kind: "capacity" as const, target: capacityRef, input, config };
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const policyRef = { id: "test.policy", version: "1" };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: mode === "normal" ? [{ ref: policyRef, config: null }] : [] });
  node.registerPolicy({ ref: policyRef, rewrite(request) { rewrites++; return request; }, authorize(request) { assert.deepEqual(request.input, input); assert.deepEqual(request.config, config); return true; } });
  node.registerCapacity({ ref: capacityRef, validateInput(value) { assert.deepEqual(value, input); }, validateOutput() {}, async execute(value, ctx) {
    calls++; assert.deepEqual(value, input);
    if (mode === "cancel") await gate;
    return { payload: { kind: "succeeded", value: true }, evidence: { verified: true }, measurements: [] };
  } }, { create(context) { assert.deepEqual(context.config, config); return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(frame) {
    drivers++;
    if (frame.continuation.entry === "again") return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    return { kind: "dispatch", actions: [action], continuation: { entry: frame.wake.kind === "start" ? "repeat" : "again", state: null }, wait: { all: ["large"] } };
  } });
  await node.start(); const receipt = await client.client.submit({ requestKey: mode, agent: agentRef, input: null, config: null });
  await eventually(() => calls === 1, "large input reached execute", 4000).catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], recovery: f.inspectRecovery(), work: f.observer.query("SELECT stage FROM work_items"), actions: f.observer.query("SELECT json_extract(snapshot_json,'$.blocked') blocked FROM actions"), reports: f.observer.query("SELECT substr(report_json,1,800) report FROM action_reports") })); throw error; });
  const id = f.observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID])[0]!.id as string;
  if (mode === "cancel") {
    await client.client.requestCancel({ requestKey: "cancel-large", runID: receipt.runID, reason: "test" }); release();
  }
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "run terminal", 4000).catch(error => { t.diagnostic(JSON.stringify({ drivers, failures: [...failures], work: f.observer.query("SELECT kind,stage FROM work_items"), blocked: f.observer.query("SELECT json_extract(snapshot_json,'$.blocked') blocked FROM runs"), reports: f.observer.query("SELECT state FROM report_processing") })); throw error; });
  await eventually(() => f.observer.query("SELECT id FROM action_observations WHERE action_id=?", [id])[0], "report observed", 4000);
  const view = await client.client.getAction({ actionID: id });
  assert.deepEqual(view.original, action); assert.deepEqual(view.request.input, input); assert.deepEqual(view.request.config, config);
  assert.equal(view.outcome?.kind, mode === "cancel" ? "cancelled" : "succeeded");
  assert.equal(rewrites, mode === "normal" ? 1 : 0); assert.equal(calls, 1); assert.equal(drivers, mode === "cancel" ? 1 : 3); assert.equal(injected, true);
  assert.equal(f.observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID]).length, 1);
  if (mode === "before-commit") assert.deepEqual(preCommit, { actions: 0, sealed: 1, published: 0 });
  await eventually(() => f.observer.query("SELECT value_id FROM action_request_staging").length === 0, "old staging ownership collected", 3000);
  const row = f.observer.query("SELECT request_json,snapshot_json FROM actions WHERE id=?", [id])[0]!;
  assert.ok(Buffer.byteLength(row.request_json as string) < 4096, "fixed request must reference its chunked values");
  assert.ok(Buffer.byteLength(row.snapshot_json as string) < 4096, "mutable snapshots must not repeat request data");
  const stored = JSON.parse(row.request_json as string);
  if (mode === "inline") assert.equal(stored.valueSource, undefined, "legacy inline representation remains readable");
  else {
    const valueID = stored.valueSource.value.id;
    assert.ok(f.observer.query("SELECT offset_bytes FROM value_chunks WHERE value_id=?", [valueID]).length >= 2);
    assert.equal(f.observer.query("SELECT v.value_id FROM value_references v JOIN history h ON h.operation_id=v.operation_id WHERE v.value_id=? AND h.type='core.suspend' AND h.subject_id=?", [valueID, receipt.runID]).length, 1);
    assert.equal(f.observer.query("SELECT value_id FROM action_request_staging WHERE value_id=?", [valueID]).length, 0);
    assert.throws(() => readFixedActionRequest(f.observer, "different-action", row.request_json), /Invalid fixed Action request source/);
    const claims = f.observer.query("SELECT result_json FROM history WHERE type='validation.claimed' AND json_extract(result_json,'$.assignment.encoding')='action-assignment-v1'");
    assert.equal(claims.length, 1); assert.ok(Buffer.byteLength(claims[0]!.result_json as string) < 8192);
    if (mode === "normal") {
      const output = f.observer.query("SELECT payload_json FROM validation_jobs WHERE json_extract(payload_json,'$.phase')='report-output' LIMIT 1")[0]!;
      const payload = JSON.parse(output.payload_json as string);
      assert.equal(payload.context.actionRequestSource.actionID, id);
      assert.equal(payload.context.actionRequestSource.source.value.id, valueID);
      assert.equal(payload.context.prepared.input, null); assert.equal(payload.context.prepared.config, null); assert.equal(payload.config, null);
      assert.ok(Buffer.byteLength(output.payload_json as string) < 8192, "output validation reuses fixed input/config");
    }
  }
  const history = await client.client.getHistory({ subject: { kind: "action", actionID: id }, limit: 100 });
  assert.deepEqual((history.items.find(item => item.type === "action.accepted")!.data as any).original, action);
  await worker.close(); await f.restart();
  const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual((await reopened.client.getAction({ actionID: id })).request, view.request);
});

test("cancel during Action input staging reclaims unpublished chunks", { timeout: 10000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const seal = ValueStore.prototype.seal; let held = false, calls = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(release);
  t.mock.method(ValueStore.prototype, "seal", async function(this: ValueStore, id: string, owner: string) {
    if (id.startsWith("action-input:") && !held) { held = true; await gate; }
    return seal.call(this, id, owner);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [] });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { calls++; return { payload: { kind: "succeeded", value: null }, evidence: { source: "test" }, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", actions: [{ key: "large", kind: "capacity", target: capacityRef, input: "x".repeat(90000), config: null }], continuation: { entry: "next", state: null }, wait: { all: ["large"] } };
  } });
  await node.start(); const run = await client.client.submit({ requestKey: "cancel-staging", agent: agentRef, input: null, config: null });
  await eventually(() => held, "input chunks staged", 3000);
  const valueID = f.observer.query("SELECT value_id FROM action_request_staging")[0]!.value_id as string;
  assert.ok(f.observer.query("SELECT offset_bytes FROM value_chunks WHERE value_id=?", [valueID]).length >= 2);
  await client.client.requestCancel({ requestKey: "cancel", runID: run.runID, reason: "cancel during staging" }); release();
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [run.runID])[0], "cancelled", 3000);
  await eventually(() => f.observer.query("SELECT id FROM value_manifests WHERE id=?", [valueID]).length === 0, "unbound input collected", 3000);
  assert.equal(f.observer.query("SELECT id FROM actions").length, 0); assert.equal(calls, 0);
  assert.equal(f.observer.query("SELECT value_id FROM action_request_staging").length, 0);
  assert.equal(f.observer.query("SELECT value_id FROM value_references WHERE value_id=?", [valueID]).length, 0);
  assert.equal(f.observer.query("SELECT offset_bytes FROM value_chunks WHERE value_id=?", [valueID]).length, 0);
});
