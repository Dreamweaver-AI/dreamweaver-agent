import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 legal checkpoints remain readable and retain consecutive identities across response chunks", { timeout: 15_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-response-repro-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction");
  const authentication = new StaticAuthentication(credentials);
  const service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 2500, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let release!: () => void, continueSaving!: () => void, executeCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const nextSave = new Promise<void>(resolve => { continueSaving = resolve; });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executeCalls++;
    assert.deepEqual(await context.saveCheckpoint("s".repeat(1900)), { revision: 1, value: "s".repeat(1900) });
    await nextSave;
    assert.deepEqual(await context.saveCheckpoint("small"), { revision: 2, value: "small" }); await gate;
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null },
      actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "i".repeat(200), config: null }], wait: { all: ["one"] } };
  } });
  try {
    assert.equal((await client.getInfo()).maxResponseBytes, 2500);
    await node.start();
    const receipt = await client.client.submit({ requestKey: "response-admission-repro", agent: agentRef, input: null, config: null });
    const row = await eventually(() => {
      const candidate = observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0];
      if (!candidate) return false;
      const view = JSON.parse(candidate.snapshot_json as string);
      return view.checkpoint?.value === "s".repeat(1900) ? candidate : false;
    }, "first committed Action checkpoint").catch(error => { throw new Error(`${error.message}; work=${JSON.stringify(observer.query("SELECT kind,stage FROM work_items"))}; jobs=${JSON.stringify(observer.query("SELECT state FROM driver_jobs"))}`); });
    const viewBytes = Buffer.byteLength(row.snapshot_json as string);
    assert(viewBytes > 2500);
    const view = await client.client.getAction({ actionID: row.id as string });
    assert.deepEqual(view.checkpoint, { revision: 1, value: "s".repeat(1900) });
    continueSaving();
    await eventually(() => { const current = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [row.id as string])[0]; return current && JSON.parse(current.snapshot_json as string).checkpoint?.value === "small"; }, "second committed Action checkpoint");
    assert.deepEqual((await client.client.getAction({ actionID: row.id as string })).checkpoint, { revision: 2, value: "small" });
    const command = observer.query("SELECT status,result_json FROM commands WHERE principal_id=? AND request_key=?", ["alice", "response-admission-repro"])[0]!;
    assert.equal(command.status, "applied");
    const actions = observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID]);
    assert.equal(actions.length, 1);
    assert.equal(executeCalls, 1);
    const checkpoints = observer.query("SELECT data_json FROM history WHERE subject_id=? AND type='checkpoint.committed'", [row.id as string]);
    assert.equal(checkpoints.length, 2);
    assert.deepEqual(JSON.parse(checkpoints[0]!.data_json as string).checkpoint, { revision: 1, value: "s".repeat(1900) });
    assert.deepEqual(JSON.parse(checkpoints[1]!.data_json as string).checkpoint, { revision: 2, value: "small" });
    console.log("T20_RESPONSE_GUARD", JSON.stringify({ requestKey: "response-admission-repro", runID: receipt.runID,
      actionID: actions[0]!.id, publishedMaxResponseBytes: 2500, inputBytes: 202, checkpointBytes: 1902,
      viewBytes, durableCommandStatus: command.status, executeCalls, committedCheckpoints: checkpoints.length }));
  } finally { continueSaving(); release(); await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});
