import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityContext, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["conflict", "invalid-output"] as const) test(`T12 ${mode} late report retains unresolved cancellation block`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20000, assignmentTTLms: 5000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getAction"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t12-uncertain-effects-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let releaseEffect!: () => void, releaseValidation!: () => void, active: CapacityContext | undefined, outputAuthorization = 0, calls = 0, reportEnvelope: any;
  const effectGate = new Promise<void>(resolve => { releaseEffect = resolve; });
  const validationGate = new Promise<void>(resolve => { releaseValidation = resolve; });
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
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const executor = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const policyRef = { id: "test.policy", version: "1" };
  const policy: HostPolicy = { ref: policyRef, async authorize(_request, context) { if (context.phase === "execution" && ++outputAuthorization === 2 && mode === "conflict") await validationGate; return true; } };
  const origin = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }] });
  const target = executor.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  origin.registerPolicy(policy); target.registerPolicy(policy);
  target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() { if (mode === "invalid-output") throw new Error("invalid fixed output"); }, async execute(input, context) {
    calls++; active = context; await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    await effectGate; return { payload: { kind: "succeeded", value: "reported" }, evidence: { receipt: "original" }, measurements: [] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } }, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } }; } });
  try {
    await target.start(); await origin.start(); const submitted = await client.client.submit({ requestKey: `late-${mode}`, agent: agentRef, input: null, config: null });
    await eventually(() => active && provider.records().requests.length === 1, "original effect sent"); const actionID = active!.actionID;
    await client.client.requestCancel({ requestKey: `cancel-${mode}`, runID: submitted.runID, reason: null });
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome?.kind === "cancelled" && view.blocked?.code === "RECONCILIATION_REQUIRED"; }, "cancelled unknown effect");
    releaseEffect();
    if (mode === "conflict") {
      await eventually(() => reportEnvelope && outputAuthorization === 2, "original report saved and output authorization held");
      const conflictCountBefore = f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["action.report_conflict", actionID]).length;
      const altered = structuredClone(reportEnvelope); altered.requestID = randomUUID(); altered.params.report.value.evidence = { receipt: "conflict" };
      const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify(altered) });
      assert.equal((await response.json() as { ok: boolean }).ok, false);
      assert(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["action.report_conflict", actionID]).length > conflictCountBefore);
    }
    releaseValidation();
    const observed = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.latestObservation?.result?.kind === "succeeded" && (mode !== "invalid-output" || view.latestObservation.validationError) ? view : false; }, "late report validated or rejected by fixed output");
    assert.equal(observed.blocked.code, "RECONCILIATION_REQUIRED"); assert.equal(observed.outcome.kind, "cancelled"); assert.equal(observed.latestObservation.acceptedAsOutcome, false);
    if (mode === "invalid-output") assert.equal(observed.latestObservation.validated, false);
    const action = await client.client.getAction({ actionID }); assert.equal(action.blocked?.code, "RECONCILIATION_REQUIRED");
    assert.equal(calls, 1); assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
  } finally { releaseEffect(); releaseValidation(); }
});
