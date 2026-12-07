import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T11 lost wake claim and acknowledgement responses replay their original identities", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20000, assignmentTTLms: 5000 });
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>(resolve => { releaseVerify = resolve; });
  let droppedClaim = false, verificationSeen = false, blockResume = true, calls = 0;
  const claims: { request: any; response: any }[] = [], reports: any[] = [];
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (blockResume && batch.kind === "core.resume") throw harnessError("REVISION_CONFLICT", "test wake acknowledgement barrier");
    return originalCommit.call(this, batch);
  });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "verifyLease" && reports.length === 1) { verificationSeen = true; await verifyGate; }
      if (request.method === "report" && request.params.assignment?.wake) reports.push(request.params);
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const responseBody = await response.text(), decoded = JSON.parse(responseBody);
      if (request.method === "claim" && decoded.result?.assignment?.wake) {
        claims.push({ request, response: decoded });
        if (!droppedClaim) { droppedClaim = true; outgoing.destroy(); return; }
      }
      if (request.method === "report" && request.params.assignment?.wake && reports.length === 1 && decoded.ok) { outgoing.destroy(); return; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(responseBody);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const executor = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = executor.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) { return { payload: { kind: "succeeded", value: input }, evidence: { ok: true }, measurements: [] }; }, async reconcile() { throw new Error("unexpected reconcile"); } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { calls++; return input.wake.kind === "start" ? { kind: "dispatch", continuation: { entry: "after", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"], timeoutMs: 4000 } } : { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" }; } });
  try {
    await target.start(); await node.start();
    const receipt = await client.client.submit({ requestKey: "lost-wake-ack", agent: agentRef, input: "fixed", config: null });
    await eventually(() => verificationSeen && reports.length === 1 && claims.length >= 2, "wake replay requires verification");
    assert.equal(claims[0]!.request.params.claimRequestID, claims[1]!.request.params.claimRequestID);
    assert.deepEqual(claims[0]!.response.result, claims[1]!.response.result);
    const assignment = claims[0]!.response.result.assignment;
    const wait = f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID])[0]!;
    assert.equal(assignment.waitID, wait.id); assert.equal(wait.winner, "results");
    const pending = f.observer.query("SELECT stage,result_json FROM work_items WHERE kind='run' AND subject_id=?", [receipt.runID])[0]!;
    assert.equal(pending.stage, "wake"); assert.equal(pending.result_json, null);
    const originalWake = JSON.parse(wait.wake_json as string);
    assert.equal(originalWake.waitID, wait.id); assert.equal(originalWake.facts[0].outcome.value, "fixed");
    assert.equal(f.observer.query("SELECT state FROM wake_jobs WHERE id=?", [wait.id as string])[0]!.state, "accepted");
    assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
    releaseVerify();
    await eventually(() => reports.length === 2, "same wake acknowledgement replayed");
    assert.deepEqual(reports[1], reports[0]);
    blockResume = false;
    await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID])[0], "wake then complete");
    assert.equal(calls, 2);
    assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 2);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.resume", receipt.runID]).length, 1);
    const jobs = f.observer.query("SELECT j.input_json,j.input_encoding,f.input_json frame_input FROM driver_jobs j JOIN frames f ON f.id=j.id AND f.run_id=j.run_id WHERE j.run_id=?", [receipt.runID]);
    assert.equal(jobs.length, 2);
    for (const job of jobs) { assert.equal(job.input_encoding, "frame-ref-v1"); assert.equal(job.input_json, "null"); assert.notEqual(job.frame_input, "null"); }
    const finalizations = f.observer.query("SELECT input_json,input_encoding FROM finalize_jobs WHERE run_id=?", [receipt.runID]);
    assert.equal(finalizations.length, 2);
    for (const job of finalizations) { assert.equal(job.input_encoding, "frame-ref-v1"); assert.equal(job.input_json, "null"); }
    assert.equal(f.observer.query("SELECT deadline_at FROM waits WHERE id=?", [wait.id as string])[0]!.deadline_at, wait.deadline_at);
  } finally { releaseVerify(); blockResume = false; }
});
