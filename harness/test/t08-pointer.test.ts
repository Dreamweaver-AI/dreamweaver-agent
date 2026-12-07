import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T08 changing a default pointer during remote admission revalidates inside the original deadline", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  const entries = nodeCredentials();
  entries.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["client.getVersion", "admin.adoptVersion"], domainVersion: true, definitions: [{ kind: "capacity", id: capacityRef.id }] } });
  f.auth.replace(entries);
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const reports: any[] = [], inputs: string[] = [];
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "report" && request.params.assignment?.payload?.phase === "admission") {
        reports.push(request.params.assignment);
        if (request.params.assignment.payload.ref.version === "1") await firstGate;
      }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const originSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const targetSession = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const origin = originSession.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  for (const version of ["1", "2"]) {
    const definition: CapacityDefinition = { ref: { ...capacityRef, version }, validateInput(value) { inputs.push(`${version}:${JSON.stringify(value)}`); }, validateOutput() {},
      async execute() { throw new Error("T08 admission cannot dispatch"); }, async reconcile() { throw new Error("T08 admission cannot reconcile"); } };
    target.registerCapacity(definition, { create() { return {}; } });
  }
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: { id: capacityRef.id }, input: { value: "fixed" }, config: { setting: true } }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await origin.start();
    await admin.admin.adoptVersion({ requestKey: "initial", kind: "capacity", ref: capacityRef, expectedRevision: 0, evidence: { test: "initial" } });
    const receipt = await client.client.submit({ requestKey: "pointer-during-admission", agent: agentRef, input: "input", config: null });
    await eventually(() => reports.length === 1, "first version validation held");
    const first = reports[0];
    const round = f.observer.query("SELECT * FROM prepare_rounds WHERE id=?", [first.roundID])[0]!;
    assert.equal(round.phase, "dispatch");
    assert.equal(first.payload.principalID, "alice"); assert.equal(first.payload.ref.version, "1");
    assert.deepEqual(first.payload.value, { value: "fixed" }); assert.deepEqual(first.payload.config, { setting: true });
    assert.equal(first.payload.context.runID, receipt.runID);
    assert.equal(first.payload.context.frameID, round.owner_id);
    assert.equal(first.payload.context.prepared.key, "one");
    assert.deepEqual(first.payload.context.prepared.target, { ...capacityRef, version: "1" });
    assert.equal(first.payload.context.pointerRevision, 1);
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
    const changed = await admin.admin.adoptVersion({ requestKey: "switch", kind: "capacity", ref: { ...capacityRef, version: "2" }, expectedRevision: 1, evidence: { test: "switch" } });
    assert.equal(changed.revision, 2);
    releaseFirst();
    await eventually(() => reports.some(report => report.payload.ref.version === "2"), "new version admission validation");
    const second = reports.find(report => report.payload.ref.version === "2");
    assert.equal(second.roundID, first.roundID);
    assert.equal(second.roundDeadlineAt, first.roundDeadlineAt);
    assert.deepEqual(second.payload.value, first.payload.value); assert.deepEqual(second.payload.config, first.payload.config);
    assert.equal(second.payload.principalID, "alice");
    assert.equal(second.payload.context.runID, receipt.runID); assert.equal(second.payload.context.frameID, round.owner_id);
    assert.deepEqual(second.payload.context.prepared.target, { ...capacityRef, version: "2" });
    assert.equal(second.payload.context.pointerRevision, 2);
    const current = f.observer.query("SELECT * FROM prepare_rounds WHERE id=?", [round.id as string])[0]!;
    assert.equal(current.deadline_at, round.deadline_at); assert.equal(current.created_at, round.created_at);
    assert(inputs.includes('1:{"value":"fixed"}')); assert(inputs.includes('2:{"value":"fixed"}'));
    const accepted = await eventually(() => f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID])[0] || false, "prepared action accepted");
    const action = JSON.parse(accepted.snapshot_json as string);
    assert.deepEqual(action.request.target, { ...capacityRef, version: "2" });
    assert.deepEqual(action.request.input, { value: "fixed" }); assert.deepEqual(action.request.config, { setting: true });
    assert.equal(f.observer.query("SELECT COUNT(*) AS n FROM frames WHERE run_id=?", [receipt.runID])[0]!.n, 1);
  } finally { releaseFirst(); }
});
