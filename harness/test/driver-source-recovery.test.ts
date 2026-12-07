import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { ValueStore } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("Driver source read failure preserves output validation for reassignment", { timeout: 10000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 1000 });
  const read = ValueStore.prototype.readChunk;
  let failed = false, advances = 0, validations = 0;
  t.mock.method(ValueStore.prototype, "readChunk", function(this: ValueStore, ...args: Parameters<ValueStore["readChunk"]>) {
    if (!failed && args[1].startsWith("driver:")) {
      failed = true;
      throw harnessError("INTERNAL_ERROR", "Injected source read failure", null, "uncertain");
    }
    return read.apply(this, args);
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const value = "x".repeat(96_000);
  const definition = { ref: agentRef, validateInput() {}, validateOutput(output: unknown) { validations++; assert.equal(output, value); },
    advance() { advances++; return { kind: "complete" as const, outcome: { kind: "succeeded" as const, value }, remainingActions: "cancel" as const }; } };
  let stopped = false;
  const first = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError() { if (failed) stopped = true; } });
  first.registerAgent(definition); await first.start();
  const receipt = await client.client.submit({ requestKey: "source-read-failure", agent: agentRef, input: null, config: null });
  await eventually(() => stopped, "failed validation source read");
  const outputJob = () => f.observer.query("SELECT id,state,assignment_epoch,report_json FROM validation_jobs WHERE json_extract(payload_json,'$.phase')='output'")[0]!;
  const before = outputJob();
  assert.equal(before.report_json, null, "source failure must not publish valid=false");
  assert.equal(validations, 0, "validator must not see null or partial source data");
  assert.equal((await client.client.getRun({ runID: receipt.runID })).outcome, null);
  await first.stop({ mode: "interrupt", timeoutMs: 1000 });
  f.clock.advance(1001);
  const second = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  second.registerAgent(definition); await second.start();
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "reassigned validation completed");
  assert.deepEqual((await client.client.getRun({ runID: receipt.runID })).outcome, { kind: "succeeded", value });
  const after = outputJob();
  assert.equal(after.id, before.id); assert.ok(Number(after.assignment_epoch) > Number(before.assignment_epoch));
  assert.equal(JSON.parse(after.report_json as string).valid, true);
  assert.equal(advances, 1); assert.equal(validations, 1);
  assert.equal(f.observer.query("SELECT count(*) n FROM history WHERE type='driver.reported'")[0]!.n, 1);
});

for (const finish of ["replace", "cancel"] as const) test(`unfinished Driver source is collected after ${finish}`, { timeout: 10000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 1000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  const append = ValueStore.prototype.append;
  let interrupted = false, stopped = false, advances = 0;
  t.mock.method(ValueStore.prototype, "append", function(this: ValueStore, ...args: Parameters<ValueStore["append"]>) {
    const result = append.apply(this, args);
    if (!interrupted && args[1].startsWith("driver:")) {
      interrupted = true;
      throw harnessError("INTERNAL_ERROR", "Injected interrupted Driver staging", null, "uncertain");
    }
    return result;
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const value = "x".repeat(96_000);
  const definition = { ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    advances++; return { kind: "complete" as const, outcome: { kind: "succeeded" as const, value }, remainingActions: "cancel" as const };
  } };
  const first = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError() { if (interrupted) stopped = true; } });
  first.registerAgent(definition); await first.start();
  const receipt = await client.client.submit({ requestKey: "interrupted-driver-source", agent: agentRef, input: null, config: null });
  await eventually(() => stopped, "interrupted source staging");
  const source = f.observer.query("SELECT s.value_id,s.assignment_id,m.written_bytes,m.total_bytes FROM driver_value_staging s JOIN value_manifests m ON m.id=s.value_id")[0]!;
  assert.ok(source); assert.ok(Number(source.written_bytes) > 0); assert.ok(Number(source.written_bytes) < Number(source.total_bytes));
  assert.equal(f.observer.query("SELECT count(*) n FROM history WHERE type='value.unbound_retired'")[0]!.n, 0, "live assignment is not collectible");
  if (finish === "replace") {
    const second = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    second.registerAgent(definition); await second.start();
    await first.stop({ mode: "interrupt", timeoutMs: 1000 }); f.clock.advance(1001);
  } else await client.client.requestCancel({ requestKey: "cancel-upload", runID: receipt.runID, reason: "stop" });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "Run terminated");
  await eventually(() => f.observer.query("SELECT count(*) n FROM value_manifests WHERE id=?", [source.value_id as string])[0]!.n === 0, "old Driver source collected");
  assert.deepEqual((await client.client.getRun({ runID: receipt.runID })).outcome, finish === "replace" ? { kind: "succeeded", value } : { kind: "cancelled", reason: "stop" });
  assert.equal(advances, finish === "replace" ? 2 : 1, "only the unaccepted pure Driver job can be rerun");
  assert.equal(f.observer.query("SELECT count(*) n FROM driver_value_staging")[0]!.n, 0);
  assert.equal(f.observer.query("SELECT count(*) n FROM value_manifests WHERE state='published'")[0]!.n, finish === "replace" ? 1 : 0);
  const quota = f.observer.query("SELECT reserved_bytes,(SELECT COALESCE(sum(total_bytes),0) FROM value_manifests) actual FROM value_capacity")[0]!;
  assert.equal(quota.reserved_bytes, quota.actual);
});
