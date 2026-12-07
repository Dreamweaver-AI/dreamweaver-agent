import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

for (const restart of [false, true]) {
  test(`T08 offline validation retains its original deadline${restart ? " across coordinator restart" : " until timeout"}`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t08-deadline-provider-"));
    const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
    const server = await startEffectServer(provider);
    t.after(async () => { await server.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
    let releaseDriver!: () => void, driverCalls = 0;
    const driverGate = new Promise<void>(resolve => { releaseDriver = resolve; });
    const workerA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const workerB = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const origin = workerA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    const target = workerB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
      await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "received", value: input }) });
      throw new Error("unexpected execute");
    }, async reconcile() { throw new Error("unexpected reconcile"); } };
    target.registerCapacity(definition, { create() { return {}; } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() {
      driverCalls++; await driverGate;
      return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
    } });
    try {
      await target.start(); await origin.start();
      const receipt = await client.client.submit({ requestKey: `offline-deadline-${restart}`, agent: agentRef, input: "input", config: null });
      await eventually(() => driverCalls === 1, "Driver is held while target goes offline");
      await target.stop({ mode: "interrupt", timeoutMs: 500 });
      releaseDriver();
      const round = await eventually(() => f.observer.query("SELECT * FROM prepare_rounds WHERE owner_kind=? AND phase=?", ["frame", "dispatch"])[0], "durable dispatch preparation");
      const frame = f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID])[0]!;
      assert.equal(round.owner_id, frame.id); assert.equal(frame.state, "open");
      assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
      f.clock.advance(100);
      if (restart) {
        await f.restart();
        const persisted = f.observer.query("SELECT * FROM prepare_rounds WHERE id=?", [round.id as string])[0]!;
        assert.equal(persisted.deadline_at, round.deadline_at); assert.equal(persisted.created_at, round.created_at);
        assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
        assert.equal(f.observer.query("SELECT state FROM frames WHERE id=?", [frame.id as string])[0]!.state, "open");
        f.clock.advance((round.deadline_at as number) - f.clock.now());
        await eventually(() => {
          const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
          return row && JSON.parse(row.snapshot_json as string).blocked || false;
        }, "original deadline blocks after restart");
        const reconnected = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
        const run = await reconnected.client.getRun({ runID: receipt.runID });
        assert.equal(run.blocked?.code, "VERSION_UNAVAILABLE"); assert.equal(run.frameCount, 1);
        assert.equal(run.rootActionCount, 0); assert.equal(run.outcome, null);
        assert.equal(f.observer.query("SELECT deadline_at FROM prepare_rounds WHERE id=?", [round.id as string])[0]!.deadline_at, round.deadline_at);
        assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
        assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 0);
        // Blocking uses durable state; it does not restore the active Core handle.
      } else {
        f.clock.advance((round.deadline_at as number) - f.clock.now());
        await eventually(() => {
          const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
          return row && JSON.parse(row.snapshot_json as string).blocked || false;
        }, "preparation timeout blocked");
        const run = await client.client.getRun({ runID: receipt.runID });
        assert.equal(run.blocked?.code, "VERSION_UNAVAILABLE");
        assert.equal(run.frameCount, 1); assert.equal(run.rootActionCount, 0); assert.equal(run.outcome, null);
        assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
        assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 0);
        assert.equal(f.observer.query("SELECT state FROM frames WHERE id=?", [frame.id as string])[0]!.state, "open");
      }
      assert.equal(provider.records().requests.length, 0);
    } finally { releaseDriver(); }
  });
}

test("T08 remote preparation reassignment keeps the round deadline and fences the old report", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 500 });
  let releaseOld!: () => void, firstAssignment: any, oldResponse: any, secondValidations = 0;
  const held = new Promise<void>(resolve => { releaseOld = resolve; });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "report" && request.params.assignment?.payload?.phase === "admission") {
        firstAssignment ??= request.params.assignment;
        await held;
      }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text();
      if (request.method === "report" && request.params.assignment?.payload?.phase === "admission") oldResponse = JSON.parse(text);
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const sessionC = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const old = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const replacement = sessionC.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
  const definition = (onInput: () => void): CapacityDefinition => ({ ref: capacityRef, validateInput() { onInput(); }, validateOutput() {}, async execute() { throw new Error("unexpected execute"); }, async reconcile() { throw new Error("unexpected reconcile"); } });
  old.registerCapacity(definition(() => {}), { create() { return {}; } });
  replacement.registerCapacity(definition(() => { secondValidations++; }), { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await old.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "admission-reassign", agent: agentRef, input: "input", config: null });
    await eventually(() => firstAssignment || false, "first admission report held");
    const round = f.observer.query("SELECT * FROM prepare_rounds WHERE id=?", [firstAssignment.roundID])[0]!;
    assert.equal(f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID]).length, 0);
    f.clock.advance(firstAssignment.deadlineAt - f.clock.now());
    await replacement.start();
    await eventually(() => secondValidations > 0 && (f.observer.query("SELECT assignment_epoch FROM validation_jobs WHERE id=?", [firstAssignment.jobID])[0]?.assignment_epoch as number) > firstAssignment.assignmentEpoch, "reassigned admission validated");
    const job = f.observer.query("SELECT * FROM validation_jobs WHERE id=?", [firstAssignment.jobID])[0]!;
    const current = f.observer.query("SELECT * FROM prepare_rounds WHERE id=?", [round.id as string])[0]!;
    assert.equal(current.deadline_at, round.deadline_at); assert.equal(current.created_at, round.created_at);
    assert.equal(job.round_id, round.id); assert.deepEqual(JSON.parse(job.payload_json as string), firstAssignment.payload);
    assert.equal(job.assignment_epoch, firstAssignment.assignmentEpoch + 1);
    releaseOld();
    await eventually(() => oldResponse || false, "old report rejected");
    assert.equal(oldResponse.ok, false);
  } finally { releaseOld(); }
});
