import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { copyJson, harnessError } from "../src/contract/index.js";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const failure of ["resource", "forged-invalid", "cached-invalid"] as const) test(`T20 unisolated report remains unknown after ${failure}`, { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-unisolated-report-")), databasePath = join(directory, "db.sqlite");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true }); const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const original = Object.getOwnPropertyDescriptors;
  t.after(async () => { Object.getOwnPropertyDescriptors = original; await worker.close({ timeoutMs: 200 }); await client.close(); observer.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  let cached: unknown; try { copyJson({ bad: undefined }); } catch (error) { cached = error; }
  const synthetic = failure === "resource" ? new RangeError("simulated allocation failure") : failure === "forged-invalid" ? harnessError("INVALID_ARGUMENT", "simulated external failure") : cached;
  const issues: Array<{ code: string; disposition: string }> = [];
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError: info => issues.push(info) });
  let calls = 0, actionID = "", attemptID = "";
  const value = { payload: { kind: "succeeded" as const, value: "original" }, evidence: null, measurements: [] };
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; actionID = context.actionID; attemptID = context.attemptID; provider.apply(actionID, "once");
    Object.getOwnPropertyDescriptors = ((item: object) => { if (item === value) { Object.getOwnPropertyDescriptors = original; throw synthetic; } return original(item); }) as typeof original;
    return value;
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start(); const run = await client.client.submit({ requestKey: `unisolated-${failure}`, agent: agentRef, input: null, config: null });
  await eventually(() => actionID && issues.some(error => error.code === "INTERNAL_ERROR" && error.disposition === "uncertain") || false, "unisolated result marked uncertain");
  value.payload.value = "mutated after return";
  const stopped = await node.stop({ mode: "interrupt", timeoutMs: 200 });
  assert.equal(stopped.stopped, false); assert.deepEqual(stopped.remainingActionIDs, [actionID]);
  assert.equal(observer.query("SELECT COUNT(*) AS n FROM action_reports WHERE action_id=?", [actionID])[0]!.n, 0);
  assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1);
  t.diagnostic(JSON.stringify({ failure, runID: run.runID, actionID, attemptID, issues, reportCount: 0, calls, remaining: stopped.remainingActionIDs }));
});
