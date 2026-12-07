import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import type { RunView } from "../src/contract/index.js";
import { createManagementService } from "../src/execution/management.js";
import { createQueryAccess } from "../src/execution/queries.js";
import type { RPCRequest } from "../src/contract/index.js";
import { SQLiteStore, readRunSnapshot, readRunHistory, readCommandEvidenceRequest, type CommitBatch } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";
import { agentRef, eventually, nodeCredentials, nodesFixture, rejects } from "./fixtures/node.js";

test("adoption evidence shares one source through lost COMMIT confirmation, queries and reopen", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["client.getVersion", "client.getCommand", "client.getHistory", "admin.adoptVersion"], domainVersion: true, definitions: [{ kind: "agent", id: agentRef.id }] } }); f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  let admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { throw new Error("No execution expected"); } }); await node.start();
  let armed = false, injected = false;
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (!injected && input.kind === "version.adopt") armed = true;
    const restore = setWholeJsonLimitForTest(32768);
    try { return commit.call(this, input); } finally { restore(); armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; exec.call(this, sql); throw new Error("Lost adoption confirmation"); }
    return exec.call(this, sql);
  });
  const request = { requestKey: "large-evidence", kind: "agent" as const, ref: agentRef, expectedRevision: 0, evidence: { text: "e".repeat(35000) } };
  await assert.rejects(admin.admin.adoptVersion(request), (e: any) => e.info?.disposition === "uncertain");
  await eventually(() => injected && f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch === 2, "storage recovery");
  const pointer = await admin.admin.adoptVersion(request); assert.deepEqual(pointer.evidence, request.evidence);
  assert.deepEqual(await admin.client.getVersion({ kind: "agent", id: agentRef.id }), pointer);
  assert.deepEqual((await admin.client.getCommand({ requestKey: request.requestKey }))!.result, pointer);
  const reader = new SQLiteStore(f.databasePath, { coordinatorEpoch: 2 });
  try {
    const access = createQueryAccess(reader), principal = credentials[2]!.grant;
    const query: RPCRequest = { protocolVersion: "harness/1", requestID: "command-source-read", binding: { domainID: reader.domainID, principalID: "admin" }, method: "client.getCommand", params: { requestKey: request.requestKey } };
    let chunks = 0;
    const originalQuery = reader.query.bind(reader);
    t.mock.method(reader, "query", (sql: string, params?: Parameters<SQLiteStore["query"]>[1]) => { if (sql.startsWith("SELECT length_bytes,chunk_digest,payload_blob FROM value_chunks")) chunks++; return originalQuery(sql, params); });
    const value = await access.handle(query, principal, () => principal);
    assert.equal(chunks, 1, "the authorized command source is decoded once");
    const descriptor = access.prepareFragmentAuthorization(query, value, principal);
    for (let i = 0; i < 20; i++) access.authorizeFragmentDescriptor(query, descriptor, principal);
    assert.equal(chunks, 1, "fragment authorization does not reconstruct the command source");
    assert.throws(() => access.authorizeFragmentDescriptor(query, descriptor, { ...principal, definitions: [] }), /not authorized|not allowed|permission|Definition|definition/);
  } finally { reader.close(); }
  await assert.rejects(admin.admin.adoptVersion({ ...request, evidence: "different" }), rejects("REQUEST_CONFLICT"));
  const history = await admin.client.getHistory({ subject: { kind: "version", definitionKind: "agent", id: agentRef.id } });
  assert.deepEqual((history.items[0]!.data as any).pointer.evidence, request.evidence);
  for (const row of f.observer.query("SELECT request_json,result_json FROM commands")) { assert.ok(Buffer.byteLength(row.request_json as string) < 4096); assert.ok(Buffer.byteLength(row.result_json as string) < 4096); }
  assert.ok(Buffer.byteLength(f.observer.query("SELECT evidence_json FROM version_pointers")[0]!.evidence_json as string) < 4096);
  assert.equal(f.observer.query("SELECT id FROM value_manifests WHERE id LIKE 'command-value:%'").length, 1);
  await worker.close(); await f.restart(); admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  assert.deepEqual(await admin.admin.adoptVersion(request), pointer); assert.deepEqual(await admin.client.getVersion({ kind: "agent", id: agentRef.id }), pointer);
});

test("resume evidence publishes with the frozen command and history and rejects changed replay", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-command-evidence-")), databasePath = join(directory, "db.sqlite"), clock = { now: () => 1000 };
  let store = new SQLiteStore(databasePath, { clock });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const view: RunView = { id: "run-evidence", rootID: "run-evidence", parentActionID: null, revision: 0, agent: agentRef, input: null, config: null,
    lifecycle: null, continuation: { entry: "start", state: null }, wait: null, outcome: null, cancelRequested: false, cancellation: null,
    blocked: { code: "VERSION_UNAVAILABLE", message: "offline", details: null }, limits: { maxDepth: 2, maxActions: 5, maxFrames: 2, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null }, rootActionCount: 0, frameCount: 0, createdAt: 1000, updatedAt: 1000, completedAt: null };
  store.commit(batch("seed-evidence-run", [write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json) VALUES(?,?,?,?,?)", [view.id, "alice", 0, 0, { json: view as never }]),
    write("INSERT INTO work_items(id,kind,subject_id,stage,available_at,payload_json) VALUES(?,?,?,?,?,?)", ["work", "run", view.id, "blocked", 1000, { json: null }])]));
  const principal = { principalID: "admin", roles: ["admin" as const], operations: ["admin.resumeRun" as const], managedPrincipalIDs: ["alice"], definitions: [{ kind: "agent" as const, id: agentRef.id }] };
  const makeService = () => createManagementService(store, { clock, prepareTimeoutMs: 1000, authorizeRun(id) { return readRunSnapshot(store, store.query("SELECT snapshot_json FROM runs WHERE id=?", [id])[0]!.snapshot_json); } });
  const original = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) { const restore = setWholeJsonLimitForTest(32768); try { return original.call(this, input); } finally { restore(); } });
  const request = { requestKey: "resume-evidence", runID: view.id, expectedRevision: 0, evidence: { text: "r".repeat(35000) } };
  const resumed = await makeService().resumeRun(request, principal); assert.equal(resumed.blocked, null);
  assert.deepEqual(await makeService().resumeRun(request, principal), resumed);
  assert.throws(() => makeService().resumeRun({ ...request, evidence: null }, principal), /different command|another command/);
  const stored = store.query("SELECT request_json FROM commands")[0]!.request_json as string; assert.ok(Buffer.byteLength(stored) < 4096);
  assert.deepEqual(readCommandEvidenceRequest(store, stored), request);
  const event = store.query("SELECT data_json FROM history WHERE type='run.resumed_by_operator'")[0]!;
  assert.deepEqual((readRunHistory(store, view.id, "run.resumed_by_operator", event.data_json) as any).evidence, request.evidence);
  store.close(); store = new SQLiteStore(databasePath, { clock }); assert.deepEqual(await makeService().resumeRun(request, principal), resumed);
});
