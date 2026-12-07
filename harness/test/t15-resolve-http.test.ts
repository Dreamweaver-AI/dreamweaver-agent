import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { canonicalJson } from "../src/contract/index.js";
import { SQLiteStore, ValueStore, reportOperationID, reportValueOwner } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const kind of ["succeeded", "invalid", "failed"] as const) test(`T15 operator settlement via HTTP uses fixed output validation: ${kind}`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resolveAction", "client.getAction", "client.getRun", "client.getHistory"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: "test.echo" }, { kind: "agent", id: "test.agent" }] } });
  f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-resolve-http-"));
  const provider = new ExternalEffectStore(join(directory, "effect.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let outputCalls = 0;
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const capacity: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput(value) { outputCalls++; if (value !== "valid") throw new Error("invalid output"); }, async execute() {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "one", value: "performed" }) });
    throw new Error("lost provider response");
  } };
  node.registerCapacity(capacity, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  await node.start(); const run = await client.client.submit({ requestKey: `operator-${kind}`, agent: agentRef, input: null, config: null });
  const row = await eventually(() => { const r = f.observer.query("SELECT * FROM actions WHERE run_id=?", [run.runID])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.blocked ? r : false; }, "unknown effect blocked");
  const action = await admin.client.getAction({ actionID: row.id as string });
  const records = provider.records(); assert.equal(records.requests.length, 1); assert.equal(records.effects.length, 1);
  const result = kind === "failed" ? { kind: "failed" as const, error: { code: "EXTERNAL_FAILED", message: "provider receipt", details: null } } : { kind: "succeeded" as const, value: kind === "invalid" ? "invalid" : "valid" };
  const request = { requestKey: `resolve-${kind}`, actionID: action.id, expectedRevision: action.revision, resolution: { kind: "settle" as const, result, measurements: [{ name: "operator.checks", value: 1, unit: "count" }] }, evidence: { receipt: records.effects[0]!.id } };
  const settled = await admin.admin.resolveAction(request);
  assert.equal(settled.outcome?.kind, kind === "succeeded" ? "succeeded" : "failed");
  assert.equal(settled.latestObservation?.source, "operator");
  assert.equal(settled.latestObservation?.validated, kind !== "invalid");
  assert.equal(outputCalls, kind === "failed" ? 0 : 1);
  assert.deepEqual(await admin.admin.resolveAction(request), settled);
  const history = await admin.client.getHistory({ subject: { kind: "action", actionID: action.id } });
  const observed = history.items.filter(item => item.type === "action.observed" && (item.data as { observation?: { source?: string } }).observation?.source === "operator");
  assert.equal(observed.length, 1); assert.equal(observed[0]!.runID, run.runID); assert.equal(observed[0]!.attemptID, null);
  assert.deepEqual((observed[0]!.data as { observation: unknown }).observation, settled.latestObservation);
  assert.equal(f.observer.query("SELECT * FROM action_measurements WHERE observation_id=?", [settled.latestObservation!.id]).length, 1);
  await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).completedAt !== null;
  }, "Run completion after operator settlement");
  const runView = await admin.client.getRun({ runID: run.runID });
  const runHistory = await admin.client.getHistory({ subject: { kind: "run", runID: run.runID } });
  for (const type of ["run.accepted", "run.frame_created", "run.decision_committed", "wait.created", "wait.resolved", "run.completed"]) assert(runHistory.items.some(item => item.type === type), type);
  assert(runHistory.items.every((item, index) => index === 0 || item.sequence > runHistory.items[index - 1]!.sequence));
  assert.equal((runHistory.items.find(item => item.type === "run.completed")!.data as { completedAt: number }).completedAt, runView.completedAt);
  assert.equal(provider.records().requests.length, 1);
});

for (const reportStorage of ["inline", "reference", "corrupt-reference"] as const) test(`T15 allow_retry uses a prior authorized recheck with ${reportStorage} evidence`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resolveAction", "admin.recheckAction", "client.getAction"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: "test.echo" }, { kind: "agent", id: "test.agent" }] } });
  f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-safe-retry-"));
  const provider = new ExternalEffectStore(join(directory, "effect.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let executeCalls = 0, reconcileCalls = 0;
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executeCalls++;
    const response = await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: "effect" }) });
    const receipt = await response.json();
    if (executeCalls === 1) throw new Error("lost receipt");
    return { payload: { kind: "succeeded", value: "done" }, evidence: { receipt }, measurements: [] };
  }, async reconcile(_input, context) {
    reconcileCalls++;
    const effects = provider.records().effects;
    assert.equal(effects.length, 1);
    return { payload: { kind: "retryable" }, evidence: { dedupeKey: context.actionID, receipt: effects[0]!.id }, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  await node.start(); const run = await client.client.submit({ requestKey: "safe-retry", agent: agentRef, input: null, config: null });
  const row = await eventually(() => { const r = f.observer.query("SELECT * FROM actions WHERE run_id=?", [run.runID])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.blocked ? r : false; }, "unknown effect");
  const before = await admin.client.getAction({ actionID: row.id as string });
  await assert.rejects(admin.admin.resolveAction({ requestKey: "unsafe-retry", actionID: before.id, expectedRevision: before.revision, resolution: { kind: "allow_retry" }, evidence: { explanation: "no proof" } }), (error: any) => error.info?.code === "RECONCILIATION_REQUIRED");
  assert.equal(provider.records().requests.length, 1);
  await admin.admin.recheckAction({ requestKey: "safe-recheck", actionID: before.id, expectedRevision: before.revision, reason: "verify provider deduplication" });
  const checked = await eventually(() => { const r = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [before.id])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.latestObservation?.source === "reconcile" && a?.latestAttempt?.finishedAt !== null && a; }, "safe retry advice");
  assert.equal(reconcileCalls, 1); assert.equal(executeCalls, 1);
  if (reportStorage !== "inline") {
    // Test-only upgrade of an already accepted report to the future reference
    // representation; real reference intake remains behind its safety gate.
    const report = f.observer.query("SELECT * FROM action_reports WHERE id=?", [checked.latestObservation.id])[0]!;
    const bytes = Buffer.from(report.report_json as string), attached = new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    const value = { id: `test-retry:${report.id}`, owner: reportValueOwner(attached.domainID, before.id, report.attempt_id as string, "reconcile"), encoding: "utf8-v1",
      length: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") };
    try {
      const values = new ValueStore(attached, bytes.length * 2); values.begin(value); values.append(value.id, value.owner, 0, bytes); await values.seal(value.id, value.owner);
      attached.commit({ operationID: `test:publish:${report.id}`, kind: "test.report_publication", subjectID: before.id, request: {}, writes: [], valuePublications: [value], evidence: null, result: null });
    } finally { attached.close(); }
    const db = new DatabaseSync(f.databasePath);
    try {
      const operationID = reportOperationID(before.id, report.attempt_id as string, "reconcile");
      db.exec("BEGIN IMMEDIATE; DROP TRIGGER action_reports_immutable; DROP TRIGGER history_no_update");
      db.prepare("INSERT INTO value_references(value_id,operation_id) VALUES(?,?)").run(value.id, operationID);
      db.prepare("UPDATE action_reports SET report_json='null',report_value_id=? WHERE id=?").run(value.id, report.id);
      const original = JSON.parse(db.prepare("SELECT request_json FROM history WHERE operation_id=?").get(operationID)!.request_json as string);
      delete original.report;
      db.prepare("UPDATE history SET request_json=? WHERE operation_id=?").run(canonicalJson({ ...original, reportID: report.id, reportValue: value }), operationID);
      db.exec("CREATE TRIGGER action_reports_immutable BEFORE UPDATE ON action_reports BEGIN SELECT RAISE(ABORT, 'immutable pending report'); END; CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END; COMMIT");
      if (reportStorage === "corrupt-reference") {
        db.exec("DROP TRIGGER value_chunk_no_update");
        const damaged = Buffer.from(bytes); damaged[0] = damaged[0]! ^ 1;
        db.prepare("UPDATE value_chunks SET payload_blob=? WHERE value_id=? AND offset_bytes=0").run(damaged, value.id);
      }
    } finally { db.close(); }
  }
  const retry = { requestKey: "safe-retry-command", actionID: before.id, expectedRevision: checked.revision, resolution: { kind: "allow_retry" as const }, evidence: { receipt: provider.records().effects[0]!.id } };
  if (reportStorage === "corrupt-reference") {
    await assert.rejects(admin.admin.resolveAction(retry), (error: any) => error.info?.code === "RECONCILIATION_REQUIRED");
    assert.equal(provider.records().requests.length, 1); assert.equal(executeCalls, 1);
    return;
  }
  const allowed = await admin.admin.resolveAction(retry);
  assert.equal(allowed.id, before.id); assert.equal(allowed.request.target.version, capacityRef.version);
  assert.deepEqual(await admin.admin.resolveAction(retry), allowed);
  await eventually(() => provider.records().requests.length === 2, "same logical Action retried");
  await eventually(() => { const r = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [before.id])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.outcome?.kind === "succeeded"; }, "retry result accepted");
  assert.equal(provider.records().effects.length, 1); assert.equal(executeCalls, 2);
});


test("T15 operator validation report is fenced when management scope is revoked", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 1000 });
  const credentials = nodeCredentials();
  const adminGrant = { principalID: "admin", roles: ["admin" as const], operations: ["admin.resolveAction" as const, "client.getAction" as const], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity" as const, id: "test.echo" }, { kind: "agent" as const, id: "test.agent" }] };
  credentials.push({ token: "admin-token", grant: adminGrant }); f.auth.replace(credentials);
  let release!: () => void, held = false, oldResponse: { ok: boolean; error?: { code: string } } | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    const first = request.method === "report" && request.params.assignment?.payload?.operation === "admin.resolveAction" && !held;
    if (first) { held = true; await gate; }
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    const value = await response.text(); if (first) oldResponse = JSON.parse(value);
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(value);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { throw new Error("effect unknown"); } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  try {
    await node.start(); const run = await client.client.submit({ requestKey: "operator-revoke-submit", agent: agentRef, input: null, config: null });
    const row = await eventually(() => { const r = f.observer.query("SELECT * FROM actions WHERE run_id=?", [run.runID])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.blocked ? r : false; }, "unknown action blocked");
    const action = await admin.client.getAction({ actionID: row.id as string });
    const request = { requestKey: "operator-revoke", actionID: action.id, expectedRevision: action.revision, resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: "verified" }, measurements: [] }, evidence: { receipt: "provider" } };
    const pending = admin.admin.resolveAction(request); await eventually(() => held, "output validation report held");
    f.auth.replace(credentials.map(entry => entry.token === "admin-token" ? { ...entry, grant: { ...adminGrant, managedPrincipalIDs: [] } } : entry));
    await assert.rejects(pending, (error: any) => error.info?.disposition === "uncertain");
    release(); await eventually(() => oldResponse || false, "revoked report response");
    assert.equal(oldResponse!.ok, false); assert.equal(oldResponse!.error?.code, "FORBIDDEN");
    assert.equal(f.observer.query("SELECT status FROM commands WHERE principal_id=? AND request_key=?", ["admin", request.requestKey])[0]!.status, "pending");
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=? AND source='operator'", [action.id])[0]!.n, 0);
    f.clock.advance(30001); f.auth.replace(credentials);
    await assert.rejects(admin.admin.resolveAction(request), (error: any) => error.info?.code === "VERSION_UNAVAILABLE");
  } finally { release(); }
});
