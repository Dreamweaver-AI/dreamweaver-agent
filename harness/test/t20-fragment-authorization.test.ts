import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { createQueryAccess } from "../src/execution/queries.js";
import { StaticAuthentication, type PrincipalGrant } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 Action fragments recheck current task and target authorization", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-fragment-auth-")), databasePath = join(directory, "coordinator.sqlite");
  const entries = nodeCredentials(); entries[0]!.grant.operations.push("client.getAction");
  const auth = new StaticAuthentication(entries), service = await startCoordinator({ databasePath, authentication: auth, limits: { maxResponseBytes: 2500, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() {
    return { payload: { kind: "failed", error: { code: "EXPECTED", message: "m".repeat(900), details: null } }, evidence: { receipt: "original" }, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "i".repeat(200), config: null }], wait: { all: ["one"] } }; } });
  await node.start();
  const run = await client.client.submit({ requestKey: "fragment-action-auth", agent: agentRef, input: null, config: null });
  const action = await eventually(() => { const row = observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [run.runID])[0]; return row && JSON.parse(row.snapshot_json as string).latestObservation ? row : false; }, "large original Action");
  const initial = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token", "harness-fragment-version": "2", "harness-fragment-limit": "2500" },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID: "auth-test", binding: client.binding, method: "client.getAction", params: { actionID: action.id } }) });
  const id = initial.headers.get("harness-fragment-id"), first = Buffer.from(await initial.arrayBuffer());
  assert(id); assert.equal(initial.headers.get("harness-fragment-version"), "2");
  const revoked = structuredClone(entries); revoked[0]!.grant.definitions = revoked[0]!.grant.definitions.filter(item => item.kind !== "capacity");
  auth.replace(revoked);
  const resume = () => fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" }, body: JSON.stringify({ id, offset: first.length }) });
  assert.equal((await resume()).status, 403);
  auth.replace(entries);
  assert.equal((await resume()).status, 403, "a rejected continuation retires the original snapshot");
});

test("T20 cached version snapshots recheck the originally returned Ref", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-fragment-version-"));
  const store = new SQLiteStore(join(directory, "coordinator.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const query = createQueryAccess(store);
  const principal: PrincipalGrant = { principalID: "alice", roles: ["client"], operations: ["client.getVersion"], definitions: [{ kind: "agent", id: "agent", versions: ["2"] }] };
  const request = { protocolVersion: "harness/1" as const, requestID: "version", binding: { domainID: store.domainID, principalID: "alice" }, method: "client.getVersion" as const, params: { kind: "agent" as const, id: "agent" } };
  const original = { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: null, updatedAt: 1 };
  assert.throws(() => query.authorizeFragment(request, original, principal), (error: unknown) => !!error && typeof error === "object" && "info" in error && (error.info as { code?: string }).code === "FORBIDDEN");
  principal.definitions[0]!.versions = ["1"];
  assert.doesNotThrow(() => query.authorizeFragment(request, original, principal));
});

test("T20 a fragmented adoption rechecks authorization without reapplying its command", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-fragment-adoption-")), databasePath = join(directory, "coordinator.sqlite");
  const entries = nodeCredentials();
  entries.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.adoptVersion", "client.getCommand"], domainVersion: true,
    definitions: [{ kind: "agent", id: agentRef.id, versions: [agentRef.version] }] } });
  const auth = new StaticAuthentication(entries), service = await startCoordinator({ databasePath, authentication: auth, limits: { maxResponseBytes: 1024, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
  t.after(async () => { await worker.close(); await admin.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start();
  const params = { requestKey: "fragmented-adoption", kind: "agent" as const, ref: agentRef, expectedRevision: 0, evidence: { text: "e".repeat(1800) } };
  const initial = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-token", "harness-fragment-version": "2", "harness-fragment-limit": "1024" },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID: "adoption-auth", binding: admin.binding, method: "admin.adoptVersion", params }) });
  const id = initial.headers.get("harness-fragment-id"), first = Buffer.from(await initial.arrayBuffer());
  assert(id); assert.equal(initial.headers.get("harness-fragment-version"), "2");
  assert.equal(observer.query("SELECT revision FROM version_pointers WHERE kind='agent' AND id=?", [agentRef.id])[0]!.revision, 1);
  const revoked = structuredClone(entries); revoked[2]!.grant.definitions = []; auth.replace(revoked);
  const continuation = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-token" }, body: JSON.stringify({ id, offset: first.length }) });
  assert.equal(continuation.status, 403);
  auth.replace(entries);
  const replay = await admin.admin.adoptVersion(params);
  assert.equal(replay.revision, 1); assert.deepEqual(replay.evidence, params.evidence);
  assert.equal(observer.query("SELECT COUNT(*) n FROM history WHERE type='version.adopted'")[0]!.n, 1);
  assert.equal(observer.query("SELECT revision FROM version_pointers WHERE kind='agent' AND id=?", [agentRef.id])[0]!.revision, 1);
});

test("T20 an oversized version rejection remains a deterministic error and receipt", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-fragment-error-")), databasePath = join(directory, "coordinator.sqlite");
  const entries = nodeCredentials();
  entries.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.adoptVersion", "client.getCommand"], domainVersion: true,
    definitions: [{ kind: "agent", id: agentRef.id, versions: "*" }] } });
  const auth = new StaticAuthentication(entries), service = await startCoordinator({ databasePath, authentication: auth, limits: { maxResponseBytes: 1024, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
  t.after(async () => { await worker.close(); await admin.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start();
  const params = { requestKey: "fragmented-version-error", kind: "agent" as const, ref: { id: agentRef.id, version: "界".repeat(500) }, expectedRevision: 0, evidence: { reason: "missing version" } };
  const rejected = (error: unknown) => error instanceof HarnessError && error.info.code === "VERSION_UNAVAILABLE" && error.info.disposition === "rejected"
    && (error.info.details as { version?: string }).version === params.ref.version;
  await assert.rejects(admin.admin.adoptVersion(params), rejected);
  await assert.rejects(admin.admin.adoptVersion(params), rejected);
  const command = await admin.client.getCommand({ requestKey: params.requestKey });
  assert.equal(command?.status, "rejected"); assert.equal(command.error?.code, "VERSION_UNAVAILABLE");
  assert.equal(observer.query("SELECT COUNT(*) n FROM commands WHERE principal_id='admin' AND request_key=?", [params.requestKey])[0]!.n, 1);
  assert.equal(observer.query("SELECT COUNT(*) n FROM version_pointers WHERE kind='agent' AND id=?", [agentRef.id])[0]!.n, 0);
});
