import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { migrate } from "../src/persistence/migrations.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { createManagementService } from "../src/execution/management.js";
import type { ActionView, RunView } from "../src/contract/index.js";
import { batch, write } from "./fixtures/storage.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture, rejects } from "./fixtures/node.js";

test("T15 resume reuses expired dispatch candidate and frame with durable receipt", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resumeRun", "client.getRun", "client.getCommand"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "agent", id: "test.agent" }, { kind: "capacity", id: "test.echo" }] } });
  f.auth.replace(credentials);
  let release!: () => void, calls = 0, executeCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const targetSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = targetSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const capacity: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { executeCalls++; return { payload: { kind: "succeeded", value: "ok" }, evidence: null, measurements: [] }; } };
  target.registerCapacity(capacity, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    calls++;
    if (input.continuation.entry !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    await gate;
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  try {
    await target.start(); await node.start();
    const receipt = await client.client.submit({ requestKey: "resume-submit", agent: agentRef, input: null, config: null });
    await eventually(() => calls === 1, "first Driver");
    await target.stop({ mode: "interrupt", timeoutMs: 500 }); release();
    const round = await eventually(() => f.observer.query("SELECT * FROM prepare_rounds WHERE owner_kind='frame' AND phase='dispatch'")[0], "candidate preparation");
    const frame = f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID])[0]!;
    const candidate = f.observer.query("SELECT * FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]!;
    f.clock.advance((round.deadline_at as number) - f.clock.now());
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked || false; }, "blocked Run");
    const before = await admin.client.getRun({ runID: receipt.runID });
    assert.equal(before.blocked?.code, "VERSION_UNAVAILABLE");
    const request = { requestKey: "resume", runID: receipt.runID, expectedRevision: before.revision, evidence: { reason: "capacity restored" } };
    const stale = { ...request, requestKey: "stale-resume", expectedRevision: before.revision - 1 };
    await assert.rejects(admin.admin.resumeRun(stale), rejects("REVISION_CONFLICT"));
    const db = new DatabaseSync(f.databasePath);
    db.prepare("UPDATE prepare_rounds SET state='accepted' WHERE id=?").run(round.id as string);
    const incompatible = { ...request, requestKey: "incompatible-round" };
    await assert.rejects(admin.admin.resumeRun(incompatible), rejects("STATE_CONFLICT"));
    db.prepare("UPDATE prepare_rounds SET state='expired' WHERE id=?").run(round.id as string);
    db.close();
    await assert.rejects(admin.admin.resumeRun(incompatible), rejects("STATE_CONFLICT"));
    const resumed = await admin.admin.resumeRun(request);
    assert.equal(resumed.blocked, null); assert.equal(resumed.frameCount, 1); assert.equal(resumed.rootActionCount, 0);
    assert.deepEqual(await admin.admin.resumeRun(request), resumed);
    await assert.rejects(admin.admin.resumeRun(stale), rejects("REVISION_CONFLICT"));
    await assert.rejects(admin.admin.resumeRun({ ...request, evidence: { reason: "different" } }), rejects("REQUEST_CONFLICT"));
    const rounds = f.observer.query("SELECT * FROM prepare_rounds WHERE owner_kind='frame' AND owner_id=? ORDER BY number", [frame.id as string]);
    assert.equal(rounds.length, 2); assert.equal(rounds[0]!.state, "expired"); assert.equal(rounds[1]!.state, "pending");
    assert.equal(f.observer.query("SELECT decision_json FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]!.decision_json, candidate.decision_json);
    assert.equal(f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM facts WHERE run_id=?", [receipt.runID]).length, 0); assert.equal(executeCalls, 0);
    const replacementSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const replacement = replacementSession.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    replacement.registerCapacity(capacity, { create() { return {}; } });
    await replacement.start();
    await eventually(() => f.observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID])[0], "original candidate dispatched after revalidation");
    assert.equal(f.observer.query("SELECT id FROM frames WHERE run_id=?", [receipt.runID])[0]!.id, frame.id);
    assert.equal(calls, 1);
    const restricted = nodeCredentials();
    restricted.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resumeRun", "client.getRun"], managedPrincipalIDs: [], definitions: [{ kind: "agent", id: "test.agent" }] } });
    f.auth.replace(restricted);
    await assert.rejects(admin.admin.resumeRun(request), rejects("FORBIDDEN"));
  } finally { release(); }
});

 test("T15 output preparation resumes original frame and fences late validation", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resumeRun", "client.getRun"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "agent", id: "test.agent" }] } });
  f.auth.replace(credentials);
  let heldAssignment: any, lateResponse: any, release!: () => void, calls = 0, outputCalls = 0;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    const isOutput = request.method === "report" && request.params.assignment?.payload?.phase === "output";
    const first = isOutput && !heldAssignment;
    if (first) { heldAssignment = request.params.assignment; await barrier; }
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    const result = await response.text(); if (first) lateResponse = JSON.parse(result);
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(result);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() { outputCalls++; }, advance() { calls++; return { kind: "complete", outcome: { kind: "succeeded", value: "fixed" }, remainingActions: "cancel" }; } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "output-submit", agent: agentRef, input: null, config: null });
    await eventually(() => heldAssignment || false, "held output validation");
    const frame = f.observer.query("SELECT * FROM frames WHERE run_id=?", [receipt.runID])[0]!;
    const candidate = f.observer.query("SELECT decision_json FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]!;
    const round = f.observer.query("SELECT * FROM prepare_rounds WHERE id=?", [heldAssignment.roundID])[0]!;
    f.clock.advance((round.deadline_at as number) - f.clock.now());
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked || false; }, "output preparation expired");
    const before = await admin.client.getRun({ runID: receipt.runID });
    const resumed = await admin.admin.resumeRun({ requestKey: "output-resume", runID: receipt.runID, expectedRevision: before.revision, evidence: { reason: "validator available" } });
    assert.equal(resumed.frameCount, 1); assert.equal(resumed.blocked, null);
    release(); await eventually(() => lateResponse || false, "old validation response");
    assert.equal(lateResponse.ok, false);
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome || false; }, "completion after new validation");
    const result = await admin.client.getRun({ runID: receipt.runID });
    assert.deepEqual(result.outcome, { kind: "succeeded", value: "fixed" }); assert.equal(result.frameCount, 1); assert.equal(calls, 1); assert.ok(outputCalls >= 2);
    assert.equal(f.observer.query("SELECT decision_json FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]!.decision_json, candidate.decision_json);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM prepare_rounds WHERE owner_kind='frame' AND owner_id=?", [frame.id as string])[0]!.n, 2);
  } finally { release(); }
});

test("T15 cancellation wins against resume and the terminal rejection is replayed", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t);
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.requestCancel");
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resumeRun", "client.getRun"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "agent", id: "test.agent" }] } });
  f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  let calls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { calls++; throw new Error("permanent Driver failure"); } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "cancel-submit", agent: agentRef, input: null, config: null });
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked || false; }, "blocked Driver");
  const before = await admin.client.getRun({ runID: receipt.runID });
  const permanent = { requestKey: "permanent", runID: receipt.runID, expectedRevision: before.revision, evidence: { reason: "retry" } };
  await assert.rejects(admin.admin.resumeRun(permanent), rejects("STATE_CONFLICT"));
  await client.client.requestCancel({ requestKey: "cancel-before-resume", runID: receipt.runID, reason: "stop" });
  const request = { ...permanent, requestKey: "after-cancel" };
  await assert.rejects(admin.admin.resumeRun(request), rejects("RUN_TERMINAL"));
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome || false; }, "cancellation completed");
  await assert.rejects(admin.admin.resumeRun(request), rejects("RUN_TERMINAL"));
  await assert.rejects(admin.admin.resumeRun(permanent), rejects("STATE_CONFLICT"));
  const run = await admin.client.getRun({ runID: receipt.runID });
  assert.deepEqual(run.outcome, { kind: "cancelled", reason: "stop" }); assert.equal(calls, 1); assert.equal(run.frameCount, 1);
});

test("T15 v17 upgrade preserves candidate and only advances its expired preparation", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-upgrade-"));
  const path = join(directory, "coordinator.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const old = new DatabaseSync(path); migrate(old, 17);
  old.exec(`INSERT INTO runs(id,principal_id,snapshot_json) VALUES('r','alice','{}');
    INSERT INTO frames(id,run_id,number,input_json,state) VALUES('f','r',1,'{}','open');
    INSERT INTO frame_candidates(frame_id,decision_json,created_at) VALUES('f','{"kind":"dispatch"}',1);
    INSERT INTO prepare_rounds(id,owner_kind,owner_id,principal_id,phase,number,prepare_timeout_ms,created_at,deadline_at,state)
      VALUES('old','frame','f','alice','dispatch',1,10,1,11,'expired');
    INSERT INTO dispatch_preparations(frame_id,round_id,policies_json,original_json,rewritten_json,state)
      VALUES('f','old','[]','[]','[]','resolve');`);
  const checksums = old.prepare("SELECT checksum FROM schema_migrations ORDER BY version").all(); old.close();
  const upgraded = new DatabaseSync(path); migrate(upgraded);
  assert.deepEqual(upgraded.prepare("SELECT checksum FROM schema_migrations WHERE version<=17 ORDER BY version").all(), checksums);
  assert.equal(upgraded.prepare("SELECT decision_json FROM frame_candidates WHERE frame_id='f'").get()!.decision_json, '{"kind":"dispatch"}');
  upgraded.exec(`INSERT INTO prepare_rounds(id,owner_kind,owner_id,principal_id,phase,number,prepare_timeout_ms,created_at,deadline_at,state)
    VALUES('next','frame','f','alice','dispatch',2,10,12,22,'pending');`);
  assert.throws(() => upgraded.exec("UPDATE dispatch_preparations SET original_json='[1]' WHERE frame_id='f'"), /immutable/);
  upgraded.exec("UPDATE dispatch_preparations SET round_id='next' WHERE frame_id='f'");
  assert.equal(upgraded.prepare("SELECT round_id FROM dispatch_preparations WHERE frame_id='f'").get()!.round_id, "next");
  assert.throws(() => upgraded.exec("UPDATE dispatch_preparations SET round_id='old' WHERE frame_id='f'"), /invalid dispatch preparation round/);
  upgraded.close();
});


test("T15 resumes original dispatch candidate after business authorization is restored", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resumeRun", "client.getRun"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "agent", id: "test.agent" }] } });
  f.auth.replace(credentials);
  const providerDir = mkdtempSync(join(tmpdir(), "harness-t15-resume-provider-"));
  const provider = new ExternalEffectStore(join(providerDir, "effects.sqlite"));
  const effects = await startEffectServer(provider);
  t.after(async () => { await effects.close(); provider.close(); rmSync(providerDir, { recursive: true, force: true }); });
  let release!: () => void, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    calls++;
    if (input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    await gate;
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
  } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    await fetch(`${effects.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
    return { payload: { kind: "succeeded", value: "ok" }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "permission-resume-submit", agent: agentRef, input: null, config: null });
    await eventually(() => calls === 1, "Driver is held");
    const restricted = nodeCredentials();
    restricted[0]!.grant.definitions = [{ kind: "agent", id: "test.agent" }];
    restricted.push(credentials.at(-1)!); f.auth.replace(restricted); release();
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked?.code === "FORBIDDEN"; }, "target authorization blocked");
    const before = await admin.client.getRun({ runID: receipt.runID });
    const frame = f.observer.query("SELECT id FROM frames WHERE run_id=?", [receipt.runID])[0]!;
    const candidate = f.observer.query("SELECT decision_json FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]!;
    const firstRound = f.observer.query("SELECT id,state FROM prepare_rounds WHERE owner_kind='frame' AND owner_id=?", [frame.id as string])[0]!;
    assert.equal(firstRound.state, "expired"); assert.equal(provider.records().requests.length, 0);
    f.auth.replace(credentials);
    const resumed = await admin.admin.resumeRun({ requestKey: "permission-restored", runID: receipt.runID, expectedRevision: before.revision, evidence: { reason: "authorization restored" } });
    assert.equal(resumed.frameCount, 1); assert.equal(resumed.blocked, null);
    await eventually(() => provider.records().effects.length === 1, "original action delivered once");
    assert.equal(provider.records().requests.length, 1);
    assert.equal(f.observer.query("SELECT decision_json FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]!.decision_json, candidate.decision_json);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM frames WHERE run_id=?", [receipt.runID])[0]!.n, 1);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM prepare_rounds WHERE owner_kind='frame' AND owner_id=?", [frame.id as string])[0]!.n, 2);
    assert.equal(calls, 1);
  } finally { release(); }
});


test("T15 child resume receipt projects the root budget and retries a concurrent root update", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-child-resume-"));
  const clock = { now: () => 1000 };
  const store = new SQLiteStore(join(directory, "db.sqlite"), { clock });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const limits = { maxDepth: 2, maxActions: 5, maxFrames: 2, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null };
  const root: RunView = { id: "root", rootID: "root", parentActionID: null, revision: 0, agent: agentRef, input: null, config: null,
    lifecycle: "suspended", continuation: { entry: "start", state: null }, wait: null, outcome: null, cancelRequested: false, cancellation: null, blocked: null,
    limits, rootActionCount: 1, frameCount: 1, createdAt: 1000, updatedAt: 1000, completedAt: null };
  const child: RunView = { ...root, id: "child", parentActionID: "parent", lifecycle: null, blocked: { code: "VERSION_UNAVAILABLE", message: "offline", details: null }, frameCount: 0 };
  const originalRequest = { key: "child", kind: "agent" as const, target: agentRef, input: null, config: null };
  const parent: ActionView = { id: "parent", runID: root.id, revision: 0, original: originalRequest, request: { ...originalRequest, policies: [] }, status: "accepted", latestAttempt: null,
    executionCount: 0, checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null, cancelRequested: false, cancellation: null, blocked: null,
    recheckRequested: false, remoteRunID: child.id, latestObservation: null, createdAt: 1000, updatedAt: 1000, settledAt: null };
  store.commit(batch("seed-child-resume", [
    write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", [root.id, "alice", 0, 1, { json: root as never }, null]),
    write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", [parent.id, root.id, parent.request.key, 0, 0, { json: parent.request as never }, null, { json: parent as never }]),
    write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", [child.id, "alice", 0, 0, { json: child as never }, null]),
    write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", ["child-work", "run", child.id, "blocked", 0, 1000, { json: null }, null]),
  ]));
  const principal = { principalID: "admin", roles: ["admin" as const], operations: ["admin.resumeRun" as const], managedPrincipalIDs: ["alice"], definitions: [{ kind: "agent" as const, id: agentRef.id }] };
  const management = createManagementService(store, { clock, prepareTimeoutMs: 1000, authorizeRun(id) {
    assert.equal(id, child.id);
    const current = JSON.parse(store.query("SELECT snapshot_json FROM runs WHERE id=?", [id])[0]!.snapshot_json as string) as RunView;
    const currentRoot = JSON.parse(store.query("SELECT snapshot_json FROM runs WHERE id=?", [root.id])[0]!.snapshot_json as string) as RunView;
    return { ...current, rootActionCount: currentRoot.rootActionCount };
  } });
  const original = store.commit.bind(store); let raced = false, attempts = 0;
  t.mock.method(store, "commit", (input: CommitBatch) => {
    if (++attempts > 5) throw new Error("resume kept retrying");
    if (!raced && input.kind === "run.resume_requested") {
      raced = true;
      const updated = { ...root, revision: 1, rootActionCount: 2 };
      original(batch("concurrent-root-action", [write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [1, { json: updated as never }, root.id, 0])]));
    }
    return original(input);
  });
  const request = { requestKey: "child-resume", runID: child.id, expectedRevision: 0, evidence: { reason: "available" } };
  const result = await management.resumeRun(request, principal);
  assert.equal(raced, true); assert.equal(result.rootActionCount, 2); assert.equal(result.revision, 1);
  assert.equal(JSON.parse(store.query("SELECT snapshot_json FROM runs WHERE id=?", [child.id])[0]!.snapshot_json as string).rootActionCount, 1);
  assert.deepEqual(await management.resumeRun(request, principal), result);
});

test("T15 resumes the original child frame after its fixed execution policy allows it", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resumeRun", "client.getRun"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "agent", id: agentRef.id }] } });
  f.auth.replace(credentials);
  const childRef = { id: agentRef.id, version: "2" }, policyRef = { id: "test.policy", version: "1" };
  let allowed = false, childCalls = 0;
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }] });
  node.registerPolicy({ ref: policyRef, authorize(_request, context) { return context.phase !== "execution" || allowed; } });
  node.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, advance() { childCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: "child" }, remainingActions: "cancel" }; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "parent" }, remainingActions: "cancel" };
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: null, config: null }], wait: { all: ["child"] } };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "policy-resume-submit", agent: agentRef, input: null, config: null });
  const action = await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0];
    return row ? JSON.parse(row.snapshot_json as string) as ActionView : false;
  }, "child link");
  const childID = action.remoteRunID!;
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [childID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked?.code === "FORBIDDEN"; }, "child policy denied");
  const before = await admin.client.getRun({ runID: childID });
  const frame = f.observer.query("SELECT id,input_json FROM frames WHERE run_id=?", [childID])[0]!;
  assert.equal(childCalls, 0); allowed = true;
  const resumed = await admin.admin.resumeRun({ requestKey: "policy-restored", runID: childID, expectedRevision: before.revision, evidence: { reason: "policy restored" } });
  assert.equal(resumed.frameCount, 1);
  await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [childID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "succeeded"; }, "child completes original frame");
  const same = f.observer.query("SELECT id,input_json FROM frames WHERE run_id=? ORDER BY number", [childID]);
  assert.equal(same.length, 1); assert.deepEqual(same[0], frame); assert.equal(childCalls, 1);
});
