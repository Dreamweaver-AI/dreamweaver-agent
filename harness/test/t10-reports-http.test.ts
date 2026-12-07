import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition, type CapacityResult } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const scenario of ["success", "failure", "invalid-success"] as const) {
  test(`T10 ${scenario} report preserves observation, deduplicates and settles through SDK`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory"); f.auth.replace(credentials);
    const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t10-provider-"));
    const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
    const effectServer = await startEffectServer(provider);
    t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
    let reportEnvelope: any, executeCalls = 0, outputChecks = 0;
    const preparationErrors: unknown[] = [], originalCommit = SQLiteStore.prototype.commit;
    t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
      try { return originalCommit.call(this, batch); }
      catch (error) { if (batch.kind === "report.preparation_created") preparationErrors.push((error as { info?: unknown }).info ?? String(error)); throw error; }
    });
    const proxy = createServer((incoming, outgoing) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
        if (request.method === "reportAction") reportEnvelope ??= request;
        const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
        outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
      })().catch(() => outgoing.destroy());
    });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
    const address = proxy.address(); assert(address && typeof address !== "string");
    const outcome: CapacityResult = scenario === "failure" ? { kind: "failed", error: { code: "BUSINESS", message: "controlled failure", details: null } }
      : { kind: "succeeded", value: scenario === "invalid-success" ? "invalid" : "valid" };
    const measurements = [{ name: "units", value: 3, unit: "count" }], evidence = { service: "controlled" };
    const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput(value) { outputChecks++; if (value === "invalid") throw new Error("test output invalid"); }, async execute(input, context) {
      executeCalls++;
      await context.saveCheckpoint({ step: 1 });
      await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
      return { payload: outcome, evidence, measurements };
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
    const receipt = await client.client.submit({ requestKey: `report-${scenario}`, agent: agentRef, input: "input", config: null });
    const actionRow = await eventually(() => {
      const row = f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID])[0];
      if (!row) return false;
      const action = JSON.parse(row.snapshot_json as string);
      return action.latestObservation && action.outcome ? row : false;
    }, "Action observation and outcome").catch(error => { throw new Error(`${error.message}; preparationErrors=${JSON.stringify(preparationErrors.slice(0, 2))}; reports=${JSON.stringify(f.observer.query("SELECT id,action_id,phase FROM action_reports"))}; processing=${JSON.stringify(f.observer.query("SELECT * FROM report_processing"))}; rounds=${JSON.stringify(f.observer.query("SELECT id,owner_kind,phase,state FROM prepare_rounds"))}`); });
    const action = await client.client.getAction({ actionID: actionRow.id as string });
    assert.deepEqual(action.checkpoint, { revision: 1, value: { step: 1 } });
    const observation = action.latestObservation!;
    assert.equal(observation.source, "execute"); assert.deepEqual(observation.result, outcome);
    assert.deepEqual(observation.evidence, evidence); assert.deepEqual(observation.measurements, measurements);
    assert.deepEqual(observation.reported, { payload: outcome, evidence, measurements });
    assert.equal(observation.attemptID, action.latestAttempt?.id);
    const durableObservation = f.observer.query("SELECT action_id,attempt_id FROM action_observations WHERE id=?", [observation.id])[0]!;
    assert.equal(durableObservation.action_id, action.id); assert.equal(durableObservation.attempt_id, observation.attemptID);
    const storedMeasurements = f.observer.query("SELECT * FROM action_measurements WHERE observation_id=? ORDER BY ordinal", [observation.id]);
    assert.equal(storedMeasurements.length, 1); assert.deepEqual(JSON.parse(storedMeasurements[0]!.sample_json as string), measurements[0]);
    assert.equal(action.outcomeObservationID, observation.id);
    if (scenario === "invalid-success") {
      assert.equal(observation.validated, false); assert.equal(observation.acceptedAsOutcome, false); assert(observation.validationError);
      assert.equal(action.outcome?.kind, "failed"); if (action.outcome?.kind === "failed") assert.equal(action.outcome.error.code, "OUTPUT_VALIDATION_FAILED");
    } else {
      assert.equal(observation.validated, true); assert.equal(observation.acceptedAsOutcome, true); assert.deepEqual(action.outcome, outcome);
    }
    assert.equal(outputChecks, scenario === "failure" ? 0 : 1);
    assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    assert(reportEnvelope);
    const replay = async (envelope: any, token = "worker-token") => {
      const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ ...envelope, requestID: randomUUID() }) });
      return await response.json() as { ok: boolean };
    };
    assert.equal((await replay(reportEnvelope)).ok, true);
    assert.equal((await replay(reportEnvelope, "alice-token")).ok, false);
    const forged = structuredClone(reportEnvelope); forged.params.grant.incarnation = randomUUID();
    assert.equal((await replay(forged)).ok, false);
    const altered = structuredClone(reportEnvelope); altered.params.report.value.evidence = { service: "different" };
    assert.equal((await replay(altered)).ok, false);
    const conflicts = f.observer.query("SELECT data_json FROM history WHERE type=? AND subject_id=? AND operation_id IS NULL", ["action.report_conflict", action.id]);
    assert.equal(conflicts.length, 1);
    const conflict = JSON.parse(conflicts[0]!.data_json as string);
    assert.equal(conflict.actionID, action.id); assert.equal(conflict.attemptID, observation.attemptID);
    assert.equal(typeof conflict.digest, "string"); assert(!JSON.stringify(conflict).includes("different"));
    const latest = await client.client.getAction({ actionID: action.id });
    assert.equal(latest.latestObservation?.id, observation.id); assert.deepEqual(latest.outcome, action.outcome);
    assert.equal(f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [action.id]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM action_measurements WHERE observation_id=?", [observation.id]).length, 1);
    const history = await client.client.getHistory({ subject: { kind: "action", actionID: action.id } });
    for (const type of ["action.accepted", "attempt.started", "checkpoint.committed", "action.observed", "action.settled"]) assert(history.items.some(item => item.type === type), type);
    assert(history.items.every((item, index) => index === 0 || item.sequence > history.items[index - 1]!.sequence));
    const started = history.items.find(item => item.type === "attempt.started")!;
    assert.equal(started.attemptID, action.latestAttempt?.id);
    assert.equal((started.data as { mode: string }).mode, action.latestAttempt?.mode);
    const observed = history.items.filter(item => item.type === "action.observed");
    assert.equal(observed.length, 1);
    assert.equal(observed[0]!.runID, receipt.runID); assert.equal(observed[0]!.actionID, action.id);
    assert.equal(observed[0]!.attemptID, observation.attemptID);
    assert.deepEqual((observed[0]!.data as { observation: unknown }).observation, observation);
    const settled = history.items.find(item => item.type === "action.settled")!;
    assert.equal((settled.data as { sourceObservationID: string }).sourceObservationID, observation.id);
    assert.equal(f.observer.query("SELECT * FROM action_reports WHERE action_id=?", [action.id]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM facts WHERE action_id=?", [action.id]).length, 1);
    assert.equal(provider.records().requests.length, 1);
    const accepted = history.items.find(item => item.type === "action.accepted")!;
    console.log("T17_REPORT_EVIDENCE", JSON.stringify({ scenario, requestKey: `report-${scenario}`, runID: receipt.runID,
      frameID: (accepted.data as { frameID: string }).frameID, actionID: action.id, attemptID: observation.attemptID,
      observationID: observation.id, outcomeObservationID: action.outcomeObservationID, provider: provider.records() }));
  });
}
