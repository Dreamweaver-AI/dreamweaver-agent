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

for (const evidence of ["complete", "missing"] as const) {
  test(`T09 suspend unknown ${evidence} evidence ${evidence === "complete" ? "permits" : "isolates"} Action execution`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t09-unknown-provider-"));
    const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
    const server = await startEffectServer(provider);
    t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
    let operationID = "", driverCalls = 0, executeCalls = 0;
    const originalCommit = SQLiteStore.prototype.commit, originalQuery = SQLiteStore.prototype.query;
    t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
      if (batch.kind !== "core.suspend" || operationID) return originalCommit.call(this, batch);
      operationID = batch.operationID; originalCommit.call(this, batch);
      throw harnessError("INTERNAL_ERROR", "lost suspend response", { operationID }, "uncertain");
    });
    t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
      const rows = originalQuery.call(this, sql, params);
      if (operationID && evidence === "missing" && sql === "SELECT data_json FROM history WHERE subject_id=? AND type=?" && params[1] === "wait.created") return [];
      return rows;
    });
    const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
      executeCalls++;
      await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
      return { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] };
    }, async reconcile() { throw new Error("unexpected reconcile"); } };
    const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    target.registerCapacity(definition, { create() { return {}; } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
      driverCalls++;
      return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
    } });
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: `suspend-gate-${evidence}`, agent: agentRef, input: "input", config: null });
    await eventually(() => operationID !== "" && f.observer.getCommit(operationID), "original suspend evidence persisted");
    if (evidence === "complete") {
      await eventually(() => provider.records().requests.length === 1, "effect after matching unknown resolution");
      assert.equal(executeCalls, 1);
    } else {
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(executeCalls, 0); assert.equal(provider.records().requests.length, 0);
      const action = f.observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID])[0]!;
      assert.equal(f.observer.query("SELECT * FROM business_attempts WHERE action_id=?", [action.id as string]).length, 0);
      assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind=? AND subject_id=?", ["action", action.id as string])[0]!.stage, "accepted");
    }
    assert.equal(driverCalls, 1);
  });
}
