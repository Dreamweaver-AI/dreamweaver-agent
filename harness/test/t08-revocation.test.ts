import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { write } from "./fixtures/storage.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const revoke of ["subject", "worker-node", "worker-definition"] as const) {
  test(`T08 ${revoke} authorization revoked after finalize ack blocks batch commit`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t08-auth-provider-"));
    const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
    const server = await startEffectServer(provider);
    t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
    let holding = true, attempted = 0, calls = 0;
    const original = SQLiteStore.prototype.commit;
    t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
      if (batch.kind !== "core.suspend") return original.call(this, batch);
      attempted++;
      if (!holding) return original.call(this, batch);
      return original.call(this, { ...batch, writes: [...batch.writes, write("UPDATE runs SET revision=revision+0 WHERE id=? AND revision=?", [batch.subjectID, -1])] });
    });
    const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
      await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "received", value: input }) });
      throw new Error("unexpected execute");
    }, async reconcile() { throw new Error("unexpected reconcile"); } };
    const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const sessionB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    target.registerCapacity(definition, { create() { return {}; } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
      calls++;
      return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
    } });
    try {
      await target.start(); await origin.start();
      const receipt = await client.client.submit({ requestKey: `revoke-${revoke}`, agent: agentRef, input: "input", config: null });
      await eventually(() => attempted > 0, "finalize accepted and suspension held");
      const frame = f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID])[0]!;
      const finalize = f.observer.query("SELECT * FROM finalize_jobs WHERE id=?", [frame.id as string])[0]!;
      assert.equal(finalize.state, "accepted");
      assert(f.observer.query("SELECT * FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]);
      const credentials = nodeCredentials();
      if (revoke === "subject") credentials[0]!.grant.definitions = [{ kind: "capacity", id: capacityRef.id }];
      else if (revoke === "worker-node") credentials[1]!.grant.nodeOperations = [];
      else credentials[1]!.grant.definitions = [{ kind: "capacity", id: capacityRef.id }, { kind: "policy", id: "test.policy" }];
      f.auth.replace(credentials);
      holding = false;
      await new Promise(resolve => setTimeout(resolve, 300));
      const run = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!.snapshot_json as string);
      assert.equal(run.lifecycle, "started"); assert.equal(run.rootActionCount, 0); assert.equal(run.wait, null);
      assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
      assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 0);
      assert.equal(f.observer.query("SELECT state FROM frames WHERE id=?", [frame.id as string])[0]!.state, "open");
      assert(f.observer.query("SELECT * FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]);
      assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.suspend", receipt.runID]).length, 0);
      assert.equal(provider.records().requests.length, 0); assert.equal(calls, 1);
    } finally { holding = false; }
  });
}
