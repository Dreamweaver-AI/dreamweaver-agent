import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SQLiteStore, readRunSnapshot, type CommitBatch } from "../src/persistence/index.js";
import { harnessError } from "../src/contract/index.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["normal", "cancel", "inline", "restart-active", "commit-before", "commit-after"] as const) test(`root submit input source / ${mode}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getCommand", "client.getRunByRequestKey", "client.requestCancel", "client.getHistory"); f.auth.replace(credentials);
  const input = { text: "x".repeat(mode === "inline" ? 10 : 90000) }, config = { text: "c".repeat(mode === "inline" ? 10 : mode === "normal" ? 80000 : 20000) };
  const request = { requestKey: mode, agent: agentRef, input, config };
  let release!: () => void, calls = 0, frames = 0, validated = 0, outputValidated = 0;
  const gate = new Promise<void>(resolve => { release = resolve; }); t.after(release);
  const failures = new Map<string, string>();
  let held = false, restarted = false, armed = false, injected = false;
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (mode === "restart-active" && !restarted && batch.kind === "driver.reported") { held = true; throw harnessError("REVISION_CONFLICT", "Hold Driver report for restart"); }
    if (!injected && (mode.startsWith("commit-") && batch.kind === "submit.registered" || mode === "normal" && batch.kind === "core.suspend")) armed = true;
    const restore = setWholeJsonLimitForTest(65536);
    try { return commit.call(this, batch); } catch (error) { failures.set(batch.kind, error instanceof Error ? error.stack! : String(error)); throw error; } finally { restore(); armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; if (mode === "commit-after" || mode === "normal") exec.call(this, sql); throw new Error("Lost submit COMMIT confirmation"); }
    return exec.call(this, sql);
  });
  let worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  let client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  function makeNode(session: typeof worker) {
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [] });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() {
    calls++; if (mode === "cancel") await gate;
    return { payload: { kind: "succeeded", value: true }, evidence: { source: "test" }, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput(value) { assert.deepEqual(value, input); validated++; }, validateOutput(value) { if (mode === "normal") assert.deepEqual(value, config); outputValidated++; }, advance(frame) {
    frames++; assert.deepEqual(frame.run.input, input); assert.deepEqual(frame.run.config, config);
    if (frame.wake.kind === "start") return { kind: "dispatch", actions: [{ key: "work", kind: "capacity", target: capacityRef, input: null, config: null }], continuation: { entry: "next", state: null }, wait: { all: ["work"] } };
    return { kind: "complete", outcome: { kind: "succeeded", value: mode === "normal" ? config : "r".repeat(20000) }, remainingActions: "cancel" };
  } });
  return node;
  }
  await makeNode(worker).start();
  if (mode.startsWith("commit-")) {
    const epoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    await assert.rejects(client.client.submit(request), (error: any) => error.info?.disposition === "uncertain");
    await eventually(() => injected && f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === epoch + 1, "submit storage recovery");
    assert.equal(f.observer.query("SELECT operation_id FROM history WHERE type='submit.registered'").length, mode === "commit-after" ? 1 : 0);
    client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  }
  const [receipt, replay] = await Promise.all([client.client.submit(request), client.client.submit(request)]);
  assert.deepEqual(replay, receipt);
  const command = f.observer.query("SELECT request_json FROM commands WHERE request_key=?", [mode])[0]!;
  assert.ok(Buffer.byteLength(command.request_json as string) < 4096, "submit command must reference its input/config");
  await assert.rejects(client.client.submit({ ...request, input: { text: "different" } }), (e: any) => e.info?.code === "REQUEST_CONFLICT");
  if (mode === "restart-active") {
    await eventually(() => held, "active root report held");
    await worker.close(); await f.restart(); restarted = true;
    worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    await makeNode(worker).start();
  }
  await eventually(() => calls === 1, "capacity executed", 4000).catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], recovery: f.inspectRecovery(), work: f.observer.query("SELECT kind,stage FROM work_items"), frames })); throw error; });
  if (mode === "cancel") { await client.client.requestCancel({ requestKey: "cancel-root", runID: receipt.runID, reason: "test" }); release(); }
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "root terminal", 4000)
    .catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], work: f.observer.query("SELECT kind,stage FROM work_items") })); throw error; });
  const view = await client.client.getRun({ runID: receipt.runID });
  assert.deepEqual(view.input, input); assert.deepEqual(view.config, config); assert.equal(view.outcome?.kind, mode === "cancel" ? "cancelled" : "succeeded");
  assert.equal(calls, 1); assert.ok(validated > 0); assert.equal(frames, mode === "cancel" ? 1 : mode === "restart-active" ? 3 : 2);
  assert.equal(f.observer.query("SELECT id FROM runs").length, 1);
  assert.ok(Buffer.byteLength(f.observer.query("SELECT snapshot_json FROM runs")[0]!.snapshot_json as string) < 4096);
  for (const row of f.observer.query("SELECT input_json FROM frames")) assert.ok(Buffer.byteLength(row.input_json as string) < 4096);
  assert.deepEqual((await client.client.getCommand({ requestKey: mode }))!.result, receipt);
  assert.deepEqual((await client.client.getRunByRequestKey({ requestKey: mode }))?.id, receipt.runID);
  const snapshot = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs")[0]!.snapshot_json as string);
  if (mode !== "inline") {
    assert.throws(() => readRunSnapshot(f.observer, { ...snapshot, inputSource: { ...snapshot.inputSource, requestKey: "foreign" } }), /Invalid submit input source/);
    await eventually(() => f.observer.query("SELECT value_id FROM submit_input_staging").length === 0, "unused submit staging reclaimed");
    assert.equal(f.observer.query("SELECT id FROM value_manifests WHERE id LIKE 'submit-input:%'").length, 1);
    for (const row of f.observer.query("SELECT payload_json FROM validation_jobs WHERE json_extract(payload_json,'$.phase')='input'")) assert.ok(Buffer.byteLength(row.payload_json as string) < 8192);
    for (const row of f.observer.query("SELECT request_json,result_json FROM history WHERE type IN ('submit.registered','submit.applied','core.start','core.resume','core.suspend','validation.claimed') AND json_extract(result_json,'$.assignment.payload.phase') IS NOT 'output'")) {
      assert.ok(Buffer.byteLength(row.request_json as string) < 8192); assert.ok(Buffer.byteLength(row.result_json as string) < 8192);
    }
  } else assert.equal(f.observer.query("SELECT run_id FROM root_run_inputs").length, 0);
  if (mode === "normal") {
    assert.equal(injected, true, "Core dispatch confirmation loss recovered with referenced rootAfter"); assert.equal(outputValidated, 1);
    const output = f.observer.query("SELECT payload_json FROM validation_jobs WHERE json_extract(payload_json,'$.phase')='output'")[0]!;
    const payload = JSON.parse(output.payload_json as string);
    assert.equal(payload.config, null); assert.equal(payload.context.runConfigSource.runID, receipt.runID);
    assert.ok(Buffer.byteLength(output.payload_json as string) < 8192, "Agent output validation must reuse the original Run config source");
  }
  if (mode === "restart-active") assert.ok(f.observer.query("SELECT operation_id FROM history WHERE type='core.recovery_suspend'").length);
  if (mode === "cancel") assert.deepEqual((await client.client.getCommand({ requestKey: "cancel-root" }))!.result, await client.client.requestCancel({ requestKey: "cancel-root", runID: receipt.runID, reason: "test" }));
  await worker.close(); await f.restart();
  const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual(await reopened.client.submit(request), receipt);
  assert.deepEqual(await reopened.client.getRun({ runID: receipt.runID }), view);
});
