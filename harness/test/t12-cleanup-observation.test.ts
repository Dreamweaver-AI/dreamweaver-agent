import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { harnessError } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["invalid-output", "conflict", "conflict-at-commit", "valid-output"] as const) test(`T12 ${mode} observed before cancellation cleanup uses the same effect evidence`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20000, assignmentTTLms: 5000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getAction"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t12-cleanup-order-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let holdCleanup = true, injectedConflict = false, release!: () => void, actionID = "", reportEnvelope: any;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (holdCleanup && batch.kind === "cancel.action_cleanup") throw harnessError("REVISION_CONFLICT", "test asynchronous cleanup barrier");
    if (mode === "conflict-at-commit" && batch.kind === "cancel.action_cleanup" && !injectedConflict) {
      // Another accepted command can record a conflicting report after cleanup's
      // reads but before its write lock. The locked guard must force reevaluation.
      originalCommit.call(this, { operationID: randomUUID(), kind: "action.report_conflict", subjectID: batch.subjectID,
        request: { actionID: batch.subjectID, source: "test commit boundary" }, writes: [], evidence: { conflict: true }, result: null });
      injectedConflict = true;
    }
    return originalCommit.call(this, batch);
  });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction") reportEnvelope ??= request;
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const targetSession = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() { if (mode === "invalid-output") throw new Error("fixed output invalid"); }, async execute(input, context) {
    actionID = context.actionID;
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    await gate;
    return { payload: { kind: "succeeded", value: mode === "valid-output" ? "x".repeat(90_000) : "reported" }, evidence: { receipt: "original" }, measurements: [] };
  } }, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: `cleanup-order-${mode}`, agent: agentRef, input: null, config: null });
    await eventually(() => !!actionID && provider.records().requests.length === 1, "external effect dispatched");
    await client.client.requestCancel({ requestKey: `cancel-${mode}`, runID: receipt.runID, reason: null });
    release();
    const observed = await eventually(async () => {
      const view = await client.client.getAction({ actionID }).catch(error => { if (error instanceof HarnessError && error.info.code === "STATE_CONFLICT") return null; throw error; });
      return view?.latestObservation?.result?.kind === "succeeded" ? view : false;
    }, "observation saved before cleanup");
    assert(observed);
    assert.equal(observed.outcome, null);
    assert.equal(observed.latestObservation?.validated, mode !== "invalid-output");
    if (mode === "conflict") {
      assert(reportEnvelope);
      const altered = structuredClone(reportEnvelope); altered.requestID = randomUUID(); altered.params.report.value.evidence = { receipt: "conflict" };
      const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify(altered) });
      assert.equal((await response.json() as { ok: boolean }).ok, false);
      assert(f.observer.query("SELECT id FROM history WHERE subject_id=? AND type=?", [actionID, "action.report_conflict"]).length > 0);
    }
    holdCleanup = false;
    const settled = await eventually(async () => {
      const view = await client.client.getAction({ actionID }).catch(error => { if (error instanceof HarnessError && error.info.code === "STATE_CONFLICT") return null; throw error; });
      return view?.outcome?.kind === "cancelled" ? view : false;
    }, "cancellation cleanup completed");
    assert(settled);
    assert.equal(settled.blocked?.code ?? null, mode === "valid-output" ? null : "RECONCILIATION_REQUIRED");
    const action = await client.client.getAction({ actionID });
    assert.deepEqual(action.blocked, settled.blocked);
    assert.equal(action.latestObservation?.acceptedAsOutcome, false);
    assert.equal(injectedConflict, mode === "conflict-at-commit");
    assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    if (mode === "valid-output") {
      const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]!;
      assert(Buffer.byteLength(row.snapshot_json as string) < 3000);
      assert.equal(JSON.parse(row.snapshot_json as string).snapshotFormat, "action-fields-v1");
      await originSession.close(); await targetSession.close(); await client.close();
      await f.restart();
      const recovered = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
      const restored = await recovered.client.getAction({ actionID });
      assert.deepEqual(restored.outcome, action.outcome);
      assert.deepEqual(restored.latestObservation, action.latestObservation);
      assert.equal(restored.blocked, null);
    }
  } finally { holdCleanup = false; release(); }
});
