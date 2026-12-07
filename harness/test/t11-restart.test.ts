import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type AdvanceInput, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { write } from "./fixtures/storage.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const boundary of ["waiting", "winner"] as const) test(`T11 service restart at ${boundary} retains wait and creates the next frame once`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20_000, assignmentTTLms: 5_000 });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t11-restart-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseEffect!: () => void;
  const gate = new Promise<void>(resolve => { releaseEffect = resolve; });
  let failResume = boundary === "winner", resumeFailures = 0, executeCalls = 0;
  const driverFrames: AdvanceInput[] = [];
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (!failResume || input.kind !== "core.resume") return originalCommit.call(this, input);
    resumeFailures++;
    return originalCommit.call(this, { ...input, writes: [...input.writes, write("UPDATE runs SET revision=revision+0 WHERE id=? AND revision=?", [input.subjectID, -1])] });
  });
  // Stable proxy address reconnects the same node incarnations to the restarted coordinator.
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body: Buffer.concat(chunks) });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++;
    if (boundary === "waiting") await gate;
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: input }, evidence: { provider: "controlled" }, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    driverFrames.push(structuredClone(input));
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "after", state: null }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"], timeoutMs: 10_000 } };
    return { kind: "complete", outcome: { kind: "succeeded", value: input.wake.kind }, remainingActions: "cancel" };
  } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: `restart-${boundary}`, agent: agentRef, input: "input", config: null, limits: { maxFrames: 2 } });
    const before = await eventually(() => {
      const wait = f.observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID])[0];
      if (!wait) return false;
      return boundary === "waiting" ? wait.winner === null && executeCalls > 0 && wait : wait.winner === "results" && resumeFailures > 0 && wait;
    }, `wait at ${boundary} restart boundary`);
    const runBefore = JSON.parse(f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!.snapshot_json as string);
    assert.equal(runBefore.lifecycle, "suspended"); assert.equal(runBefore.frameCount, 1);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.resume", receipt.runID]).length, 0);
    const originalWake = before.wake_json;
    f.clock.advance(50);
    await f.restart();
    const after = f.observer.query("SELECT * FROM waits WHERE id=?", [before.id as string])[0]!;
    assert.equal(after.deadline_at, before.deadline_at); assert.equal(after.winner, before.winner); assert.equal(after.wake_json, originalWake);
    failResume = false; releaseEffect();
    await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
      return row && JSON.parse(row.snapshot_json as string).lifecycle === "completed" || false;
    }, "Run completes after service restart");
    const run = await client.client.getRun({ runID: receipt.runID });
    assert.equal(run.frameCount, 2); assert.equal(run.outcome?.kind, "succeeded");
    const frames = f.observer.query("SELECT * FROM frames WHERE run_id=? ORDER BY number", [receipt.runID]);
    assert.equal(frames.length, 2); assert.equal(f.observer.query("SELECT * FROM frame_facts WHERE frame_id=?", [frames[1]!.id as string]).length, 2);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.resume", receipt.runID]).length, 1);
    assert.equal(f.observer.query("SELECT winner FROM waits WHERE id=?", [before.id as string])[0]!.winner, "results");
    assert.equal(driverFrames.length, 2); assert.equal(provider.records().effects.length, 2);
  } finally { releaseEffect(); failResume = false; }
});
