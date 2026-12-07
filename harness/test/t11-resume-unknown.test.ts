import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const mode of ["before", "after", "facts-mismatch", "grant-mismatch"] as const) test(`T11 Core.resume unknown ${mode} preserves original evidence and isolates unresolved work`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t11-resume-unknown-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  const originalCommit = SQLiteStore.prototype.commit, originalQuery = SQLiteStore.prototype.query;
  let operationID = "", resumeCalls = 0, driverCalls = 0;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (input.kind !== "core.resume") return originalCommit.call(this, input);
    resumeCalls++; operationID = input.operationID;
    if (mode !== "before") originalCommit.call(this, input);
    throw harnessError("INTERNAL_ERROR", "injected unknown resume", { operationID }, "uncertain");
  });
  t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
    const rows = originalQuery.call(this, sql, params);
    if (!operationID) return rows;
    if (mode === "facts-mismatch" && sql === "SELECT fact_id FROM frame_facts WHERE frame_id=? AND run_id=? ORDER BY fact_id") return [];
    if (mode === "grant-mismatch" && sql === "SELECT state,assignment_json,grant_json FROM wake_jobs WHERE id=? AND run_id=?") return rows.map(row => ({ ...row, grant_json: "null" }));
    return rows;
  });
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: { provider: "controlled" }, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    driverCalls++;
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "after", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  await target.start(); await origin.start();
  const receipt = await client.client.submit({ requestKey: `resume-unknown-${mode}`, agent: agentRef, input: "input", config: null });
  await eventually(() => operationID !== "", "original resume became uncertain");
  assert.equal(Boolean(f.observer.getCommit(operationID)), mode !== "before");
  if (mode === "after") {
    await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
      return row && JSON.parse(row.snapshot_json as string).lifecycle === "completed" || false;
    }, "matching proof resumes once");
    assert.equal(driverCalls, 2);
  } else {
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(driverCalls, 1);
  }
  assert.equal(resumeCalls, 1);
  const frames = f.observer.query("SELECT * FROM frames WHERE run_id=? ORDER BY number", [receipt.runID]);
  assert.equal(frames.length, mode === "before" ? 1 : 2);
  if (mode !== "before") assert.equal(f.observer.query("SELECT * FROM frame_facts WHERE frame_id=?", [frames[1]!.id as string]).length, 1);
  assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 1);
  assert.equal(provider.records().requests.length, 1);
});
