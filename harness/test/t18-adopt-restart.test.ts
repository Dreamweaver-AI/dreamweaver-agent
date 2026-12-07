import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T18 adoption during dispatch preparation retains the original deadline through coordinator restart", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["client.getVersion", "admin.adoptVersion"], domainVersion: true, definitions: [{ kind: "capacity", id: capacityRef.id }] } });
  f.auth.replace(credentials);
  let releaseOld!: () => void, releaseNew!: () => void;
  const oldGate = new Promise<void>(resolve => { releaseOld = resolve; }), newGate = new Promise<void>(resolve => { releaseNew = resolve; });
  const reports: any[] = [];
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "report" && request.params.assignment?.payload?.phase === "admission") {
      reports.push(request.params.assignment);
      await (request.params.assignment.payload.ref.version === "1" ? oldGate : newGate);
    }
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const targetSession = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  let executions = 0;
  for (const version of ["1", "2"]) {
    const definition: CapacityDefinition = { ref: { ...capacityRef, version }, validateInput() {}, validateOutput() {}, async execute() { executions++; throw new Error("unexpected dispatch"); }, async reconcile() { throw new Error("unexpected reconcile"); } };
    target.registerCapacity(definition, { create() { return {}; } });
  }
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "one", kind: "capacity", target: { id: capacityRef.id }, input: { fixed: true }, config: { stable: true } }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    await admin.admin.adoptVersion({ requestKey: "restart-old", kind: "capacity", ref: capacityRef, expectedRevision: 0, evidence: { test: "old" } });
    const receipt = await client.client.submit({ requestKey: "restart-prepare", agent: agentRef, input: null, config: null });
    await eventually(() => reports.some(r => r.payload.ref.version === "1"), "old report held");
    const first = reports.find(r => r.payload.ref.version === "1");
    const round = f.observer.query("SELECT * FROM prepare_rounds WHERE id=?", [first.roundID])[0]!;
    const frameID = first.payload.context.frameID;
    await admin.admin.adoptVersion({ requestKey: "restart-new", kind: "capacity", ref: { ...capacityRef, version: "2" }, expectedRevision: 1, evidence: { test: "new" } });
    releaseOld();
    await eventually(() => reports.some(r => r.payload.ref.version === "2"), "new report held");
    const second = reports.find(r => r.payload.ref.version === "2");
    assert.equal(second.roundID, first.roundID); assert.equal(second.roundDeadlineAt, first.roundDeadlineAt);
    assert.equal(second.payload.context.frameID, frameID); assert.deepEqual(second.payload.value, first.payload.value); assert.deepEqual(second.payload.config, first.payload.config);
    f.clock.advance(100); await f.restart();
    const recovered = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
    assert.equal((await recovered.client.getVersion({ kind: "capacity", id: capacityRef.id })).revision, 2);
    const persisted = f.observer.query("SELECT * FROM prepare_rounds WHERE id=?", [round.id as string])[0]!;
    assert.equal(persisted.deadline_at, round.deadline_at); assert.equal(persisted.created_at, round.created_at);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM actions WHERE run_id=?", [receipt.runID])[0]!.n, 0);
    assert.equal(f.observer.query("SELECT state FROM frames WHERE id=?", [frameID])[0]!.state, "open");
    f.clock.advance((round.deadline_at as number) - f.clock.now());
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked?.code === "VERSION_UNAVAILABLE" || false; }, "original deadline blocks");
    assert.equal(f.observer.query("SELECT deadline_at FROM prepare_rounds WHERE id=?", [round.id as string])[0]!.deadline_at, round.deadline_at);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM actions WHERE run_id=?", [receipt.runID])[0]!.n, 0);
    assert.equal(executions, 0);
    t.diagnostic(JSON.stringify({ runID: receipt.runID, frameID, roundID: round.id, deadlineAt: round.deadline_at, oldJobID: first.jobID, newJobID: second.jobID, requestKeys: ["restart-old", "restart-new"] }));
  } finally { releaseOld(); releaseNew(); }
});
