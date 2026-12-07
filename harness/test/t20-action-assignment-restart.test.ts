import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityContext } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 a fixed Action and checkpoint survive a lower-limit restart and a long recovery node identity", { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-action-restart-")), databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction"); credentials[1]!.grant.nodeIDs = "*";
  const authentication = new StaticAuthentication(credentials);
  let service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 24000, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  let client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(async () => { release(); await worker.close(); await client.close(); observer.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const input = "i".repeat(4000), config = "c".repeat(1000), checkpoint = "k".repeat(2000);
  let originalContext: CapacityContext<unknown> | undefined, executeCalls = 0;
  const initialErrors: unknown[] = [];
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError(error) { if (initialErrors.length < 2) initialErrors.push(error); } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_value, context) {
    executeCalls++; originalContext = context; provider.apply(context.actionID, "performed");
    await context.saveCheckpoint(checkpoint); await gate;
    return { payload: { kind: "succeeded", value: "late" }, evidence: null, measurements: [] };
  }, async reconcile() { return { payload: { kind: "unresolved", reason: { code: "WAIT", message: "not used", details: null } }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(frame) {
    if (frame.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" };
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input, config }], wait: { all: ["one"] } };
  } });
  await node.start();
  const run = await client.client.submit({ requestKey: "action-assignment-restart", agent: agentRef, input: null, config: null });
  const before = await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [run.runID])[0];
    const action = row && JSON.parse(row.snapshot_json as string);
    return action?.checkpoint?.value === checkpoint && originalContext ? action : false;
  }, "effect and original checkpoint").catch(error => { t.diagnostic(JSON.stringify({ runID: run.runID, initialErrors,
    jobs: observer.query("SELECT state,length(payload_json) bytes FROM validation_jobs"), work: observer.query("SELECT kind,stage FROM work_items") })); throw error; });
  const actionID = before.id as string, firstAttempt = originalContext!.attemptID;
  assert.equal(before.request.input, input); assert.equal(before.request.config, config);
  assert.equal(provider.records().effects.length, 1); assert.equal(executeCalls, 1);
  await worker.close({ timeoutMs: 10 }); await client.close(); await service.close();
  service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 1024, maxValueBytes: 256 } });
  worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const errors: unknown[] = []; let recoveredContext: CapacityContext<unknown> | undefined, recoveredInput: unknown;
  const replacement = worker.createNode({ nodeID: `node-${"n".repeat(10000)}`, concurrency: { runs: 1, actions: 1 }, onError(error) { if (errors.length < 2) errors.push(error); } });
  replacement.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { executeCalls++; throw new Error("unexpected re-execution"); },
    async reconcile(value, context) {
      recoveredInput = value; recoveredContext = context;
      const effects = provider.records().effects;
      assert.equal(effects.length, 1);
      return { payload: { kind: "settled", result: { kind: "succeeded", value: "ok" } }, evidence: { receipt: effects[0]!.id }, measurements: [{ name: "effects", value: 1, unit: null }] };
    } }, { create() { return {}; } });
  replacement.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await replacement.start();
  const info = await client.getInfo();
  const recovered = await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0];
    const action = row && JSON.parse(row.snapshot_json as string);
    return action?.latestObservation?.source === "reconcile" ? action : false;
  }, "same Action recovered by reconciliation").catch(error => {
    const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0];
    const action = row && JSON.parse(row.snapshot_json as string);
    t.diagnostic(JSON.stringify({ runID: run.runID, actionID, firstAttempt, publishedMaxResponseBytes: info.maxResponseBytes, errors,
      status: action?.status, latestAttemptID: action?.latestAttempt?.id, checkpointRevision: action?.checkpoint?.revision }));
    throw error;
  });
  assert.equal(recoveredInput, input); assert.equal(recoveredContext?.actionID, actionID); assert.equal(recoveredContext?.config, config);
  assert.equal(recoveredContext?.checkpoint.value, checkpoint);
  assert.notEqual(recoveredContext?.attemptID, firstAttempt);
  assert.equal(observer.query("SELECT COUNT(*) AS n FROM business_attempts WHERE action_id=? AND id=?", [actionID, firstAttempt])[0]!.n, 1);
  assert.equal(recovered.latestObservation.attemptID, recoveredContext!.attemptID);
  assert.equal((await client.client.getAction({ actionID })).latestObservation?.result?.kind, "succeeded");
  assert.equal(executeCalls, 1); assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1);
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID, firstAttempt, recoveryAttempt: recoveredContext!.attemptID, publishedMaxResponseBytes: info.maxResponseBytes,
    inputBytes: Buffer.byteLength(input), configBytes: Buffer.byteLength(config), checkpointBytes: Buffer.byteLength(checkpoint), recoveryNodeIDBytes: 10005,
    effects: provider.records().effects.map(effect => effect.id), executeCalls }));
});
