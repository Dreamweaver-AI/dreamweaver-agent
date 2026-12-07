import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError, type CapacityDefinition, type CapacityContext, type Checkpoint, type Json } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";
import { readCheckpointValue } from "../src/persistence/checkpoint-value.js";

for (const temporarilyMissing of [false, true]) test(`T09 concurrent checkpoint is busy and ${temporarilyMissing ? "missing lookup safely replays the original operation" : "lost response resolves the original operation"}`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory", "client.requestCancel"); f.auth.replace(credentials);
  const savedValue: Json = temporarilyMissing ? { step: 1 } : { step: 1, text: "c".repeat(70000) };
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t09-checkpoint-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>(resolve => { releaseResponse = resolve; });
  let releaseReplay!: () => void;
  const replayGate = new Promise<void>(resolve => { releaseReplay = resolve; });
  const saves: any[] = [], lookups: any[] = [];
  let busyCode = "", returned: Checkpoint | undefined, firstResolved = false, executeCalls = 0, savedActionID = "";
  let contextRef: CapacityContext | undefined;
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "checkpointAction") saves.push(request.params);
      if (request.method === "readCheckpoint") lookups.push(request.params);
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      let text = await response.text();
      if (request.method === "checkpointAction" && saves.length === 1 && JSON.parse(text).ok) { await responseGate; outgoing.destroy(); return; }
      if (temporarilyMissing && request.method === "checkpointAction" && saves.length === 2 && JSON.parse(text).ok) await replayGate;
      if (request.method === "readCheckpoint" && temporarilyMissing) {
        const envelope = JSON.parse(text); envelope.result.checkpoint = null; text = JSON.stringify(envelope);
      }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    executeCalls++; savedActionID = context.actionID; contextRef = context;
    const first = context.saveCheckpoint(savedValue).then(value => { firstResolved = true; return value; });
    try { await context.saveCheckpoint({ step: 2 }); } catch (error) { busyCode = (error as { info?: { code?: string } }).info?.code ?? "unexpected"; }
    returned = await first;
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "checkpoint-replay", agent: agentRef, input: "input", config: null });
    await eventually(() => busyCode !== "" && saves.length === 1 && savedActionID !== "", "concurrent checkpoint and first operation");
    assert.equal(busyCode, "CHECKPOINT_BUSY");
    assert.equal(firstResolved, false);
    const persisted = await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [savedActionID])[0];
      if (!row) return false;
      const checkpoint = JSON.parse(row.snapshot_json as string).checkpoint;
      return checkpoint.revision === 1 ? readCheckpointValue(f.observer, savedActionID, checkpoint) : false;
    }, "first checkpoint durable while response held");
    assert.deepEqual(persisted.value, savedValue);
    assert.equal(provider.records().requests.length, 0);
    releaseResponse();
    if (temporarilyMissing) {
      await eventually(() => lookups.length > 0 && saves.length === 2, "missing lookup replays the same checkpoint while confirmation is held");
      assert(contextRef);
      await assert.rejects(contextRef.saveCheckpoint({ step: 3 }), error => (error as { info?: { code?: string } }).info?.code === "CHECKPOINT_BUSY");
      assert.equal(firstResolved, false); assert.equal(provider.records().requests.length, 0);
      assert.deepEqual(saves[1], saves[0]);
      releaseReplay();
    }
    await eventually(() => returned && lookups.length > 0 && provider.records().requests.length === 1, "original checkpoint recovered");
    assert.equal(lookups[0].operationID, saves[0].operationID);
    assert.equal(lookups[0].attemptID, saves[0].attemptID);
    assert.deepEqual(returned, persisted); assert.equal(executeCalls, 1);
    assert.equal(provider.records().effects.length, 1);
    assert.equal(saves.length, temporarilyMissing ? 2 : 1);
    await eventually(() => f.observer.query("SELECT id FROM actions WHERE id=? AND business_terminal=1", [savedActionID])[0], "checkpoint Action settled");
    const action = await client.client.getAction({ actionID: savedActionID });
    assert.deepEqual(action.checkpoint, persisted);
    assert.equal(f.observer.query("SELECT id FROM history WHERE type='checkpoint.committed' AND subject_id=?", [savedActionID]).length, 1);
    if (!temporarilyMissing) {
      const history = await client.client.getHistory({ subject: { kind: "action", actionID: savedActionID }, limit: 20 });
      assert.deepEqual((history.items.find(item => item.type === "checkpoint.committed")!.data as { checkpoint: Json }).checkpoint, persisted);
      await client.client.requestCancel({ requestKey: "checkpoint-cancel", runID: receipt.runID, reason: "checkpoint remains observable" });
      assert.deepEqual((await client.client.getAction({ actionID: savedActionID })).checkpoint, persisted);
      await sessionA.close(); await sessionB.close(); await f.restart();
      const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
      assert.deepEqual((await reopened.client.getAction({ actionID: savedActionID })).checkpoint, persisted);
      assert.equal(executeCalls, 1); assert.equal(provider.records().effects.length, 1);
    }
  } finally { releaseResponse(); releaseReplay(); }
});

for (const invalid of ["cycle", "bigint"] as const) test(`T09 rejected ${invalid} checkpoint releases the Context for a valid save`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction"); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let actionID = "", done = false, saved: Checkpoint | null = null, saveError: string | null = null;
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    actionID = context.actionID;
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    const value = invalid === "cycle" ? cyclic : { bigint: 1n };
    await assert.rejects(context.saveCheckpoint(value as Json), error => error instanceof HarnessError && error.info.code === "INVALID_ARGUMENT");
    try { saved = await context.saveCheckpoint({ valid: true }); }
    catch (error) { saveError = error instanceof HarnessError ? error.info.code : "unexpected"; }
    done = true;
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    return input.wake.kind === "start"
      ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }
      : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" };
  } });
  await node.start();
  await client.client.submit({ requestKey: `checkpoint-invalid-${invalid}`, agent: agentRef, input: null, config: null });
  await eventually(() => done, "invalid and subsequent valid checkpoint completed");
  assert.equal(saveError, null, "a rejected local value leaves no checkpoint operation in flight");
  assert.deepEqual(saved, { revision: 1, value: { valid: true } });
  const action = await client.client.getAction({ actionID });
  assert.deepEqual(action.checkpoint, saved);
  assert.equal(f.observer.query("SELECT id FROM history WHERE type=? AND subject_id=?", ["checkpoint.committed", actionID]).length, 1);
});
