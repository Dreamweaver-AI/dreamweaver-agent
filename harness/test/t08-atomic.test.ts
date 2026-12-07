import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { connectHarness, type CapacityDefinition, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { write } from "./fixtures/storage.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T08 two rewritten Capacity actions commit together with suspension after atomic rollback", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t08-atomic-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  // T08 verifies the atomic handoff before T09 starts any Action.
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const request = JSON.parse(Buffer.concat(chunks).toString());
      if (request.method === "claim") request.params.actionAvailable = false;
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body: JSON.stringify(request) });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  let failures = 0, release = false, driverCalls = 0;
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind !== "core.suspend" || release) return originalCommit.call(this, batch);
    failures++;
    return originalCommit.call(this, { ...batch, writes: [...batch.writes, write("UPDATE runs SET revision=revision+0 WHERE id=? AND revision=?", [batch.subjectID, -1])] });
  });
  const policyRef = { id: "test.policy", version: "1" };
  const policy: HostPolicy = { ref: policyRef, rewrite(request) { return { ...request, input: { rewritten: request.input }, config: { prepared: true } }; }, authorize() { return true; } };
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "received", value: input }) });
    throw new Error("T09 execution is not under test");
  }, async reconcile() { throw new Error("unexpected reconciliation"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: { rule: "fixed" } }] });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  origin.registerPolicy(policy); target.registerPolicy(policy); target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    driverCalls++;
    return { kind: "dispatch", continuation: { entry: "next", state: { n: 2 } }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"], timeoutMs: 500 } };
  } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "atomic-batch", agent: agentRef, input: "input", config: null });
    await eventually(() => failures > 0, "injected final write rollback");
    const before = await client.client.getRun({ runID: receipt.runID });
    assert.equal(before.lifecycle, "started"); assert.equal(before.rootActionCount, 0); assert.equal(before.wait, null);
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
    assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 0);
    assert.equal(f.observer.query("SELECT state FROM frames WHERE run_id=?", [receipt.runID])[0]!.state, "open");
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.suspend", receipt.runID]).length, 0);
    assert.equal(provider.records().requests.length, 0);
    assert.equal(f.observer.query("SELECT * FROM business_attempts").length, 0);
    release = true;
    await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.suspend", receipt.runID])[0], "batch suspension committed");
    const run = await client.client.getRun({ runID: receipt.runID });
    assert.equal(run.lifecycle, "suspended"); assert.equal(run.frameCount, 1); assert.equal(run.rootActionCount, 2);
    assert.deepEqual(run.continuation, { entry: "next", state: { n: 2 } });
    assert.deepEqual(run.wait?.actionKeys, ["one", "two"]);
    const actions = f.observer.query("SELECT * FROM actions WHERE run_id=? ORDER BY action_key", [receipt.runID]);
    assert.equal(actions.length, 2);
    for (const [i, key] of ["one", "two"].entries()) {
      const view = JSON.parse(actions[i]!.snapshot_json as string);
      assert.equal(view.status, "accepted"); assert.equal(view.original.key, key); assert.equal(view.original.input, key);
      assert.deepEqual(view.request.input, { rewritten: key }); assert.deepEqual(view.request.config, { prepared: true });
      assert.deepEqual(view.request.target, capacityRef); assert.deepEqual(view.request.policies, [{ ref: policyRef, config: { rule: "fixed" } }]);
    }
    assert.equal(f.observer.query("SELECT state FROM frames WHERE run_id=?", [receipt.runID])[0]!.state, "committed");
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.suspend", receipt.runID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["wait.created", receipt.runID]).length, 1);
    for (const action of actions) assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["action.accepted", action.id as string]).length, 1);
    assert.equal(driverCalls, 1); assert.equal(provider.records().requests.length, 0);
    assert.equal(f.observer.query("SELECT * FROM business_attempts").length, 0);
  } finally { release = true; }
});
