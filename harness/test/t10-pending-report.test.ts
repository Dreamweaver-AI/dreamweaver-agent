import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["unavailable", "revoked", "missing"] as const) test(`T10 ${mode} output validation preserves the original side-effect report past its deadline`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction"); f.auth.replace(credentials);
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t10-pending-provider-"));
  const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
  const effectServer = await startEffectServer(provider);
  t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  let outputAssignments = 0, outputChecks = 0, executeCalls = 0;
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text(), decoded = JSON.parse(text);
      if (request.method === "reportAction" && decoded.ok && mode === "revoked") {
        const changed = nodeCredentials(); changed[0]!.grant.operations.push("client.getAction");
        changed[1]!.grant.definitions = changed[1]!.grant.definitions.filter(item => item.kind !== "capacity");
        f.auth.replace(changed);
      }
      if (request.method === "claim" && decoded.result?.assignment?.payload?.phase === "report-output") { outputAssignments++; outgoing.destroy(); return; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() { outputChecks++; }, async execute(input, context) {
    executeCalls++;
    await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: "fixed" }, evidence: { service: "controlled" }, measurements: [] };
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
  await target.start(); await origin.start();
  const receipt = await client.client.submit({ requestKey: "pending-output-report", agent: agentRef, input: "input", config: null });
  const report = await eventually(() => {
    const row = f.observer.query("SELECT r.* FROM action_reports r JOIN actions a ON a.id=r.action_id WHERE a.run_id=?", [receipt.runID])[0];
    if (!row) return false;
    const round = f.observer.query("SELECT id FROM prepare_rounds WHERE owner_kind=? AND owner_id=?", ["report", row.id as string])[0];
    return round && (mode === "revoked" || outputAssignments > 0) ? row : false;
  }, "report persisted and output validation unavailable");
  const round = f.observer.query("SELECT * FROM prepare_rounds WHERE owner_kind=? AND owner_id=?", ["report", report.id as string])[0]!;
  assert.equal(round.phase, "report-output"); assert.equal(outputChecks, 0); assert.equal(provider.records().requests.length, 1);
  const original = report.report_json;
  if (mode === "missing") {
    // Isolated fixture simulates a missing validation job; the report must
    // remain pending before the original deadline and defer when it expires.
    const isolated = new DatabaseSync(f.databasePath);
    try { assert.equal(isolated.prepare("DELETE FROM validation_jobs WHERE round_id=?").run(round.id).changes, 1); }
    finally { isolated.close(); }
    assert.equal(f.observer.query("SELECT state FROM report_processing WHERE report_id=?", [report.id as string])[0]!.state, "validation");
  }
  f.clock.advance((round.deadline_at as number) - f.clock.now());
  await eventually(() => f.observer.query("SELECT state FROM report_processing WHERE report_id=?", [report.id as string])[0]?.state === "deferred", "report validation deferred at original deadline");
  const persisted = f.observer.query("SELECT * FROM action_reports WHERE id=?", [report.id as string])[0]!;
  assert.equal(persisted.report_json, original);
  assert.equal(f.observer.query("SELECT deadline_at FROM prepare_rounds WHERE id=?", [round.id as string])[0]!.deadline_at, round.deadline_at);
  const action = await client.client.getAction({ actionID: report.action_id as string });
  assert.equal(action.outcome, null); assert.equal(action.executionCount, 1);
  assert.equal(action.blocked?.code, "VERSION_UNAVAILABLE");
  assert.equal(f.observer.query("SELECT stage FROM work_items WHERE kind='action' AND subject_id=?", [action.id])[0]!.stage, "blocked");
  assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
});
