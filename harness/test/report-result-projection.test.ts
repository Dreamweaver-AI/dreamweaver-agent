import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityResult, type Fact } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { readActionSnapshot, readFactOutcome, SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const scenario of ["execute-failed", "reconcile-failed", "reconcile-succeeded"] as const) {
  test(`referenced ${scenario} result keeps full query, fact and restart evidence`, { timeout: 20000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "harness-result-ref-")), databasePath = join(directory, "db.sqlite");
    const credentials = nodeCredentials();
    credentials[0]!.grant.operations.push("client.getAction", "client.getHistory");
    credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.recheckAction"], managedPrincipalIDs: ["alice"],
      definitions: [{ kind: "agent", id: agentRef.id }, { kind: "capacity", id: capacityRef.id }] } });
    const options = { databasePath, authentication: new StaticAuthentication(credentials),
      limits: { maxPayloadBytes: 10000, maxValueBytes: 512 * 1024, maxFrameBytes: 1_000_000, maxResponseBytes: 10000 },
      node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } };
    let service = await startCoordinator(options, { enableBoundReportTransfer: true });
    const observer = new SQLiteStore(databasePath, { readOnly: true });
    async function inspect<T>(read: (store: SQLiteStore) => Promise<T>): Promise<T> {
      const store = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
      try { return await read(store); } finally { store.close(); }
    }
    const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
    const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
    const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
    t.after(async () => { await worker.close(); await admin.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
    const large = "x".repeat(90_000), outcome: CapacityResult = scenario === "reconcile-succeeded"
      ? { kind: "succeeded", value: large } : { kind: "failed", error: { code: "PROVIDER_REJECTED", message: "provider result", details: { large } } };
    let executes = 0, reconciles = 0, checks = 0, wake: Fact[] | undefined;
    const errors: unknown[] = [];
    const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 },
      reportSpool: { directory: join(directory, "spool"), maxBytes: 8 * 1024 * 1024 }, onError: error => { errors.push(error); } });
    node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput(value) { checks++; assert.equal(value, large); }, async execute() {
      executes++;
      if (scenario !== "execute-failed") throw new Error("response lost; reconcile without executing again");
      return { payload: outcome, evidence: { receipt: "original" }, measurements: [] };
    }, async reconcile() { reconciles++; return { payload: { kind: "settled", result: outcome }, evidence: { receipt: "checked" }, measurements: [] }; } }, { create() { return {}; } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
      if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "done", state: null },
        actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
      wake = input.wake.facts;
      return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" };
    } });
    await node.start();
    const submitted = await client.client.submit({ requestKey: scenario, agent: agentRef, input: null, config: null });
    if (scenario !== "execute-failed") {
      const row = await eventually(() => { const r = observer.query("SELECT * FROM actions WHERE run_id=?", [submitted.runID])[0];
        return r && JSON.parse(r.snapshot_json as string).blocked ? r : false; }, "unknown original execution", 10000);
      const current = await client.client.getAction({ actionID: row.id as string });
      await admin.admin.recheckAction({ requestKey: `check-${scenario}`, actionID: current.id, expectedRevision: current.revision, reason: "query provider receipt" });
    }
    await eventually(() => wake, `fact delivered (${scenario}); errors=${JSON.stringify(errors)}`, 10000);
    assert.deepEqual(wake![0]!.outcome, outcome);
    const wait = observer.query("SELECT wake_json FROM waits WHERE run_id=?", [submitted.runID])[0]!;
    assert.equal(JSON.parse(wait.wake_json as string).encoding, "wait-fact-witness-v2");
    assert.ok(Buffer.byteLength(wait.wake_json as string) < 2000);
    const resumed = observer.query("SELECT input_encoding,input_json FROM frames WHERE run_id=? AND number=2", [submitted.runID])[0]!;
    assert.equal(resumed.input_encoding, "wait-ref-v1"); assert.ok(Buffer.byteLength(resumed.input_json as string) < 4000);
    const row = observer.query("SELECT * FROM actions WHERE run_id=?", [submitted.runID])[0]!;
    assert.equal(typeof row.outcome_projection_id, "string"); assert.equal(row.outcome_json, JSON.stringify({ kind: outcome.kind }));
    assert.ok(Buffer.byteLength(row.snapshot_json as string) < 4000);
    assert.equal(JSON.parse(row.snapshot_json as string).snapshotFormat, "action-fields-v1");
    const fact = observer.query("SELECT * FROM facts WHERE action_id=?", [row.id as string])[0]!;
    assert.equal(fact.outcome_json, "null"); assert.deepEqual(await inspect(store => readFactOutcome(store, fact)), outcome);
    const action = await client.client.getAction({ actionID: row.id as string });
    assert.deepEqual(action.outcome, outcome); assert.deepEqual(action.latestObservation!.result, outcome);
    assert.equal(action.latestObservation!.acceptedAsOutcome, true);
    await assert.rejects(inspect(store => readActionSnapshot(store, { ...store.query("SELECT * FROM actions WHERE id=?", [action.id])[0]!, outcome_json: '{"kind":"cancelled"}' })),
      "a report reference must not reinterpret an external result as a cancelled management outcome");
    let history = await client.client.getHistory({ subject: { kind: "action", actionID: action.id } });
    let settled = history.items.find(item => item.type === "action.settled");
    while (!settled && history.nextCursor) {
      history = await client.client.getHistory({ subject: { kind: "action", actionID: action.id }, cursor: history.nextCursor });
      settled = history.items.find(item => item.type === "action.settled");
    }
    assert(settled);
    assert.deepEqual((settled.data as { outcome: unknown }).outcome, outcome);
    const retained = observer.query("SELECT data_json,data_projection_id,request_json FROM history WHERE type='action.settled' AND subject_id=?", [action.id])[0]!;
    assert.equal(retained.data_json, "null"); assert.equal(typeof retained.data_projection_id, "string");
    assert.ok(Buffer.byteLength(retained.request_json as string) < 4000);
    t.diagnostic(JSON.stringify({ scenario, snapshotBytes: Buffer.byteLength(row.snapshot_json as string),
      outcomeBytes: Buffer.byteLength(row.outcome_json as string), waitBytes: Buffer.byteLength(wait.wake_json as string),
      frameInputBytes: Buffer.byteLength(resumed.input_json as string), receiptBytes: Buffer.byteLength(retained.request_json as string) }));
    assert.equal(executes, 1); assert.equal(reconciles, scenario === "execute-failed" ? 0 : 1); assert.equal(checks, scenario === "reconcile-succeeded" ? 1 : 0);
    await worker.close(); await service.close();
    service = await startCoordinator(options, { enableBoundReportTransfer: true });
    assert.deepEqual((await inspect(store => readActionSnapshot(store, store.query("SELECT * FROM actions WHERE id=?", [action.id])[0]!))).outcome, outcome);
    assert.deepEqual(await inspect(store => readFactOutcome(store, fact)), outcome);
  });
}
