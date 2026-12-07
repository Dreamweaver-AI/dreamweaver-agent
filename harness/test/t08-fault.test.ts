import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { write } from "./fixtures/storage.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const mode of ["before", "after", "bypass"] as const) {
  test(`T08 suspend ${mode === "bypass" ? "atomicity negative control" : `unknown ${mode} commit retains original identity`}`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t08-fault-provider-"));
    const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
    const server = await startEffectServer(provider);
    t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
    // Keep newly committed Actions unclaimed while checking the T08 handoff.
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
    let operationID = "", injections = 0, driverCalls = 0;
    const originalCommit = SQLiteStore.prototype.commit;
    t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
      if (batch.kind !== "core.suspend") return originalCommit.call(this, batch);
      if (injections++) throw harnessError("REVISION_CONFLICT", "test keeps later retries closed");
      operationID = batch.operationID;
      if (mode === "bypass") {
        const action = batch.writes.find(item => /^INSERT INTO actions\b/i.test(item.sql));
        assert(action, "real suspension includes an Action insert");
        // Fault injection moves the real Action insert outside the real Core handoff.
        originalCommit.call(this, { ...batch, operationID: `negative-control:${operationID}`, kind: "test.negative-control", request: { operationID }, writes: [action], events: [], evidence: null, result: null });
        return originalCommit.call(this, { ...batch, writes: [...batch.writes.filter(item => item !== action), write("UPDATE runs SET revision=revision+0 WHERE id=? AND revision=?", [batch.subjectID, -1])] });
      }
      if (mode === "after") originalCommit.call(this, batch);
      throw harnessError("INTERNAL_ERROR", "injected unknown suspend", { operationID }, "uncertain");
    });
    const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
      await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "received", value: input }) });
      throw new Error("unexpected execute");
    }, async reconcile() { throw new Error("unexpected reconcile"); } };
    const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    target.registerCapacity(definition, { create() { return {}; } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
      driverCalls++;
      return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"], timeoutMs: 500 } };
    } });
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: `suspend-${mode}`, agent: agentRef, input: "input", config: null });
    await eventually(() => operationID !== "", "suspend fault injected");
    await new Promise(resolve => setTimeout(resolve, 100));
    const frames = f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]);
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!;
    const run = JSON.parse(row.snapshot_json as string);
    const actions = f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]);
    const waits = f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID]);
    const work = f.observer.query("SELECT * FROM work_items WHERE kind=? AND subject_id=?", ["run", receipt.runID])[0]!;
    const proof = f.observer.getCommit(operationID);
    const verifyUncommitted = () => {
      assert.equal(run.lifecycle, "started"); assert.equal(run.rootActionCount, 0); assert.equal(run.wait, null);
      assert.equal(frames.length, 1); assert.equal(frames[0]!.state, "open");
      assert.equal(actions.length, 0); assert.equal(waits.length, 0); assert.notEqual(work.stage, "waiting");
      assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 0);
    };
    if (mode === "bypass") {
      assert.throws(verifyUncommitted, assert.AssertionError);
      assert.equal(actions.length, 1); assert.equal(frames[0]!.state, "open");
      assert(f.observer.getCommit(`negative-control:${operationID}`));
      assert.equal(proof, null);
    } else if (mode === "before") {
      verifyUncommitted(); assert.equal(proof, null); assert.equal(injections, 1);
    } else {
      assert(proof); assert.equal(proof.operationID, operationID);
      assert.equal(run.lifecycle, "suspended"); assert.equal(run.rootActionCount, 2); assert.equal(run.frameCount, 1);
      assert.deepEqual(run.wait.actionKeys, ["one", "two"]); assert.equal(frames[0]!.state, "committed");
      assert.equal(actions.length, 2); assert.equal(waits.length, 1); assert.equal(work.stage, "waiting"); assert.equal(injections, 1);
      assert.equal(f.observer.query("SELECT * FROM work_items WHERE kind=? AND stage=?", ["action", "accepted"]).length, 2);
      assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["wait.created", receipt.runID]).length, 1);
      for (const action of actions) assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["action.accepted", action.id as string]).length, 1);
    }
    assert.equal(driverCalls, 1); assert.equal(provider.records().requests.length, 0);
    assert.equal(f.observer.query("SELECT * FROM business_attempts").length, 0);
  });
}
