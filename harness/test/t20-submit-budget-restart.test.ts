import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { canonicalJson } from "../src/contract/index.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { migrate } from "../src/persistence/migrations.js";
import { ManualClock } from "./fixtures/control.js";
import { agentRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 original submit response budget survives pointer reprepare, competing caller, and coordinator restart", { timeout: 20_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-submit-budget-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getCommand");
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.adoptVersion"], domainVersion: true, definitions: [{ kind: "agent", id: agentRef.id }] } });
  const auth = new StaticAuthentication(credentials), clock = new ManualClock(1000);
  const node = { clock, sessionTTLms: 20_000, assignmentTTLms: 5_000, heartbeatMs: 100, pollMs: 1 };
  let service = await startCoordinator({ databasePath, authentication: auth, node, limits: { maxResponseBytes: 2500 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  let release!: () => void, held = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const originalQuery = SQLiteStore.prototype.query;
  let countRetries = false, retryReads = 0;
  t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
    if (countRetries && sql === "SELECT * FROM commands WHERE principal_id=? AND request_key=?" && params[0] === "alice" && params[1] === "pending-budget") retryReads++;
    return originalQuery.call(this, sql, params);
  });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "report" && request.params.assignment?.payload?.phase === "input") { held = true; await gate; }
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const longRef = { id: agentRef.id, version: "v".repeat(400) };
  const first = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  for (const ref of [agentRef, longRef]) first.registerAgent({ ref, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  let replacement: Awaited<ReturnType<typeof connectHarness>> | undefined, newClient: Awaited<ReturnType<typeof connectHarness>> | undefined;
  try {
    await first.start();
    await admin.admin.adoptVersion({ requestKey: "default-short", kind: "agent", ref: agentRef, expectedRevision: 0, evidence: { fixture: "short" } });
    const requestID = "r".repeat(2150), requestKey = "pending-budget", params = { requestKey, agent: { id: agentRef.id }, input: null, config: null };
    const pending = fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID, binding: client.binding, method: "client.submit", params }) }).then(async response => ({ response: await response.text() }), error => ({ error: String(error) }));
    await eventually(() => held, "first input validation report held");
    const before = observer.query("SELECT p.round_id,p.response_budget,p.fragmented_response,r.created_at,r.deadline_at FROM submit_preparations p JOIN prepare_rounds r ON r.id=p.round_id WHERE p.principal_id='alice' AND p.request_key=?", [requestKey])[0]!;
    assert(before); assert.equal(before.created_at, 1000); assert.equal(before.deadline_at, 31000); assert.equal(before.fragmented_response, 0);
    const changed = await admin.admin.adoptVersion({ requestKey: "default-long", kind: "agent", ref: longRef, expectedRevision: 1, evidence: { fixture: "long" } });
    assert.equal(changed.revision, 2);
    countRetries = true;
    const competitor = fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "short-competing", binding: client.binding, method: "client.submit", params }) }).then(async response => ({ response: await response.text() }), error => ({ error: String(error) }));
    await eventually(() => retryReads > 0, "short concurrent request reaches existing command");
    assert.equal(observer.query("SELECT status FROM commands WHERE principal_id='alice' AND request_key=?", [requestKey])[0]!.status, "pending");
    assert.equal(observer.query("SELECT response_budget FROM submit_preparations WHERE principal_id='alice' AND request_key=?", [requestKey])[0]!.response_budget, before.response_budget);
    countRetries = false;
    await service.close(); release(); await pending; await competitor;
    service = await startCoordinator({ databasePath, authentication: auth, node, limits: { maxResponseBytes: 2500 } });
    replacement = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
    newClient = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
    const next = replacement.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    for (const ref of [agentRef, longRef]) next.registerAgent({ ref, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
    await next.start();
    const retried = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "short-retry", binding: newClient.binding, method: "client.submit", params }) });
    const response = await retried.json() as { ok: boolean; error: { code: string; disposition: string } };
    assert.equal(response.ok, false); assert.equal(response.error.code, "LIMIT_EXCEEDED"); assert.equal(response.error.disposition, "rejected");
    const after = observer.query("SELECT p.round_id,p.response_budget,p.fragmented_response,p.candidate_json,r.created_at,r.deadline_at FROM submit_preparations p JOIN prepare_rounds r ON r.id=p.round_id WHERE p.principal_id='alice' AND p.request_key=?", [requestKey])[0]!;
    assert.equal(after.round_id, before.round_id); assert.equal(after.response_budget, before.response_budget); assert.equal(after.fragmented_response, before.fragmented_response);
    assert.equal(after.created_at, before.created_at); assert.equal(after.deadline_at, before.deadline_at);
    assert.deepEqual(JSON.parse(after.candidate_json as string), longRef);
    const command = await newClient.client.getCommand({ requestKey }); assert.equal(command?.status, "rejected");
    assert.equal(observer.query("SELECT id FROM runs").length, 0); assert.equal(observer.query("SELECT id FROM frames").length, 0);
    const replay = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "another-retry", binding: newClient.binding, method: "client.submit", params }) });
    const replayBody = await replay.json() as { error: { code: string } };
    assert.equal(replayBody.error.code, "LIMIT_EXCEEDED"); assert.deepEqual(await newClient.client.getCommand({ requestKey }), command);
    console.log("T20_SUBMIT_BUDGET_RESTART", JSON.stringify({ requestKey, originalRequestIDBytes: requestID.length, roundID: before.round_id,
      responseBudget: before.response_budget, createdAt: before.created_at, deadline: before.deadline_at, adoptedRevision: changed.revision,
      versionBytes: longRef.version.length, commandStatus: command!.status, runCount: 0, frameCount: 0 }));
  } finally { release(); await replacement?.close(); await newClient?.close(); await worker.close(); await admin.close(); await client.close();
    await new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("T20 schema 23 pending submit upgrades without inventing a response budget or extending its round", { timeout: 15_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-submit-v23-")), databasePath = join(directory, "db.sqlite");
  const db = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true }); migrate(db, 23);
  const request = { requestKey: "legacy-pending", agent: agentRef, input: null, config: null };
  const encoded = canonicalJson(request), fingerprint = createHash("sha256").update(encoded).digest("hex");
  const commandOwner = `submit:${canonicalJson(["alice", request.requestKey])}`;
  const workID = `submit.work:${canonicalJson(["alice", request.requestKey])}`;
  const payload = { kind: "agent", ref: agentRef, phase: "input", value: null, config: null, principalID: "alice", operation: "client.submit", context: { request, pointerRevision: null } };
  db.prepare("INSERT INTO definition_catalog(kind,id,version,registered_at) VALUES('agent',?,?,?)").run(agentRef.id, agentRef.version, 1000);
  db.prepare("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES('alice',?,'submit',?,?,'pending',NULL,NULL,1000,1000)").run(request.requestKey, encoded, fingerprint);
  db.prepare("INSERT INTO prepare_rounds(id,owner_kind,owner_id,principal_id,phase,number,prepare_timeout_ms,created_at,deadline_at,state) VALUES('legacy-round','command',?,'alice','input',1,30000,1000,31000,'pending')").run(commandOwner);
  db.prepare("INSERT INTO submit_preparations(principal_id,request_key,round_id,candidate_json,pointer_revision,limits_json) VALUES('alice',?,'legacy-round',?,NULL,'{}')").run(request.requestKey, canonicalJson(agentRef));
  db.prepare("INSERT INTO validation_jobs(id,round_id,payload_json,state) VALUES('legacy-job','legacy-round',?,'pending')").run(canonicalJson(payload));
  db.prepare("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,'submit',?,'pending',0,1000,?,NULL)").run(workID, commandOwner, canonicalJson({ principalID: "alice", requestKey: request.requestKey }));
  db.close();
  const clock = new ManualClock(1000), authentication = new StaticAuthentication(nodeCredentials());
  const service = await startCoordinator({ databasePath, authentication, node: { clock, sessionTTLms: 20_000, assignmentTTLms: 5_000, heartbeatMs: 100, pollMs: 1 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  try {
    const migrated = observer.query("SELECT p.response_budget,p.fragmented_response,p.round_id,r.created_at,r.deadline_at FROM submit_preparations p JOIN prepare_rounds r ON r.id=p.round_id WHERE p.request_key=?", [request.requestKey])[0]!;
    assert.equal(migrated.response_budget, null); assert.equal(migrated.fragmented_response, 0); assert.equal(migrated.deadline_at, 31000); assert.equal(migrated.created_at, 1000);
    await node.start(); const receipt = await client.client.submit(request);
    assert.equal(observer.query("SELECT COUNT(*) n FROM runs WHERE id=?", [receipt.runID])[0]!.n, 1);
    const after = observer.query("SELECT p.response_budget,p.fragmented_response,p.round_id,r.created_at,r.deadline_at FROM submit_preparations p JOIN prepare_rounds r ON r.id=p.round_id WHERE p.request_key=?", [request.requestKey])[0]!;
    assert.deepEqual(after, migrated);
    console.log("T20_LEGACY_SUBMIT_UPGRADE", JSON.stringify({ requestKey: request.requestKey, runID: receipt.runID, roundID: migrated.round_id,
      responseBudget: migrated.response_budget, createdAt: migrated.created_at, deadline: migrated.deadline_at }));
  } finally { await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});
