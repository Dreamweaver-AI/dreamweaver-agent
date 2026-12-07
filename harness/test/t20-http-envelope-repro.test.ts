import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, nodeCredentials } from "./fixtures/node.js";
import { run } from "./fixtures/connection.js";
import { batch, write } from "./fixtures/storage.js";

test("T20 an impossible correlated HTTP envelope is rejected before submit writes", { timeout: 15_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-envelope-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getCommand");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() { await gate; return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  try {
    await node.start();
    const requestKey = "oversized-request-id", requestID = "r".repeat(3000);
    const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID, binding: client.binding, method: "client.submit", params: { requestKey, agent: agentRef, input: null, config: null } }) });
    const body = await response.json() as { requestID: string | null; binding: unknown; ok: boolean; error: { code: string; disposition: string } };
    const command = await client.client.getCommand({ requestKey });
    console.log("T20_HTTP_ID_OBSERVED", JSON.stringify({ requestKey, requestIDBytes: Buffer.byteLength(requestID), command,
      runCount: observer.query("SELECT id FROM runs").length, responseRequestID: body.requestID, responseBinding: body.binding, error: body.error }));
    assert.equal(command, null);
    assert.equal(observer.query("SELECT id FROM runs").length, 0);
    assert.equal(body.ok, false); assert.equal(body.requestID, null); assert.equal(body.binding, null);
    assert.equal(body.error.code, "LIMIT_EXCEEDED"); assert.equal(body.error.disposition, "rejected");
    console.log("T20_HTTP_ENVELOPE_GUARD", JSON.stringify({ requestKey, requestIDBytes: Buffer.byteLength(requestID), maxResponseBytes: 2500,
      commandStatus: null, runCount: 0, responseRequestID: body.requestID, responseBinding: body.binding, error: body.error }));
  } finally { release(); await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("T20 an oversized authenticated principal cannot trigger a write with an impossible envelope", async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-principal-envelope-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(), principalID = "p".repeat(3000);
  credentials.push({ token: "long-token", grant: { ...credentials[0]!.grant, principalID, operations: ["client.requestCancel"] } });
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const epoch = observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  const store = new SQLiteStore(databasePath, { coordinatorEpoch: epoch });
  const completed = { ...run("long-root"), lifecycle: "completed", outcome: { kind: "succeeded", value: null }, completedAt: 200, blocked: null };
  store.commit(batch("long-principal-fixture", [write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json) VALUES(?,?,?,?,?)", ["long-root", principalID, completed.revision, completed.frameCount, { json: completed as never }])]));
  store.close();
  try {
    const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer long-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "short-id", binding: { domainID: observer.domainID, principalID },
        method: "client.requestCancel", params: { requestKey: "oversized-principal", runID: "long-root", reason: null } }) });
    const body = await response.json() as { requestID: string | null; binding: unknown; ok: boolean; error: { code: string; disposition: string } };
    const commands = observer.query("SELECT request_key,status,result_json FROM commands WHERE request_key=?", ["oversized-principal"]);
    console.log("T20_HTTP_PRINCIPAL_OBSERVED", JSON.stringify({ principalBytes: Buffer.byteLength(principalID), commands,
      responseRequestID: body.requestID, responseBinding: body.binding, error: body.error }));
    assert.equal(body.ok, false); assert.equal(body.error.code, "LIMIT_EXCEEDED"); assert.equal(body.error.disposition, "rejected");
    assert.equal(body.requestID, null); assert.equal(body.binding, null);
    assert.equal(observer.query("SELECT id FROM runs").length, 1);
    assert.equal(observer.query("SELECT request_key FROM commands WHERE request_key=?", ["oversized-principal"]).length, 0);
    console.log("T20_HTTP_PRINCIPAL_GUARD", JSON.stringify({ principalBytes: Buffer.byteLength(principalID), maxResponseBytes: 2500,
      existingRunID: "long-root", commandCount: 0, responseRequestID: body.requestID, responseBinding: body.binding, error: body.error }));
  } finally { observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("T20 cancellation checks the actual response before writing but preserves existing receipts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-envelope-window-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getCommand");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const epoch = observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  const store = new SQLiteStore(databasePath, { coordinatorEpoch: epoch });
  const completed = { ...run("window-root"), lifecycle: "completed", outcome: { kind: "succeeded", value: null }, completedAt: 200, blocked: null };
  store.commit(batch("envelope-window-fixture", [write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json) VALUES(?,?,?,?,?)", ["window-root", "alice", completed.revision, completed.frameCount, { json: completed as never }])]));
  store.close();
  try {
    const requestID = "r".repeat(2100), binding = { domainID: observer.domainID, principalID: "alice" };
    const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID, binding, method: "client.requestCancel", params: { requestKey: "envelope-window", runID: "window-root", reason: null } }) });
    const body = await response.json() as { requestID: string | null; binding: unknown; ok: boolean; error: { code: string; disposition: string } };
    console.log("T20_HTTP_CANCEL_WINDOW_OBSERVED", JSON.stringify({ requestKey: "envelope-window", runID: "window-root", requestIDBytes: Buffer.byteLength(requestID),
      commands: observer.query("SELECT status FROM commands WHERE principal_id=? AND request_key=?", ["alice", "envelope-window"]), responseRequestIDMatches: body.requestID === requestID, error: body.error }));
    assert.equal(observer.query("SELECT status FROM commands WHERE principal_id=? AND request_key=?", ["alice", "envelope-window"]).length, 0);
    assert.equal(body.ok, false); assert.equal(body.requestID, requestID);
    assert.equal(body.error.code, "LIMIT_EXCEEDED"); assert.equal(body.error.disposition, "rejected");
    const short = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "short", binding, method: "client.requestCancel", params: { requestKey: "envelope-window", runID: "window-root", reason: null } }) });
    assert.equal((await short.json() as { ok: boolean }).ok, true);
    const prior = observer.query("SELECT status,result_json FROM commands WHERE principal_id=? AND request_key=?", ["alice", "envelope-window"])[0]!;
    assert.equal(prior.status, "applied");
    const replay = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID, binding, method: "client.requestCancel", params: { requestKey: "envelope-window", runID: "window-root", reason: null } }) });
    const replayBody = await replay.json() as { requestID: string | null; ok: boolean; error: { code: string; disposition: string } };
    assert.equal(replayBody.ok, false); assert.equal(replayBody.requestID, requestID); assert.equal(replayBody.error.disposition, "uncertain");
    assert.deepEqual(observer.query("SELECT status,result_json FROM commands WHERE principal_id=? AND request_key=?", ["alice", "envelope-window"])[0], prior);
    console.log("T20_HTTP_CANCEL_BUDGET", JSON.stringify({ requestKey: "envelope-window", runID: "window-root", requestIDBytes: Buffer.byteLength(requestID),
      maxResponseBytes: 2500, initialError: body.error, replayError: replayBody.error, commandStatusAfterShortRequest: prior.status }));
  } finally { observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("T20 explicit submit rejects an impossible receipt before registration and preserves an existing receipt", { timeout: 15_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-submit-envelope-window-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getCommand");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const ref = { id: agentRef.id, version: "v".repeat(400) };
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerAgent({ ref, validateInput() {}, validateOutput() {}, async advance() { await gate; return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  try {
    await node.start(); const requestID = "r".repeat(2150), requestKey = "submit-window";
    const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID, binding: client.binding, method: "client.submit", params: { requestKey, agent: ref, input: null, config: null } }) });
    const body = await response.json() as { requestID: string | null; ok: boolean; error: { code: string; disposition: string } };
    const command = await client.client.getCommand({ requestKey });
    console.log("T20_HTTP_SUBMIT_WINDOW_OBSERVED", JSON.stringify({ requestKey, requestIDBytes: Buffer.byteLength(requestID), refVersionBytes: Buffer.byteLength(ref.version),
      commandStatus: command?.status ?? null, result: command?.result ?? null, responseRequestIDMatches: body.requestID === requestID, error: body.error }));
    assert.equal(command, null); assert.equal(body.ok, false); assert.equal(body.error.disposition, "rejected");
    assert.equal(observer.query("SELECT id FROM runs").length, 0);
    const short = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "short", binding: client.binding, method: "client.submit", params: { requestKey, agent: ref, input: null, config: null } }) });
    assert.equal((await short.json() as { ok: boolean }).ok, true);
    const original = await client.client.getCommand({ requestKey }); assert.equal(original?.status, "applied");
    const replay = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID, binding: client.binding, method: "client.submit", params: { requestKey, agent: ref, input: null, config: null } }) });
    const replayBody = await replay.json() as { ok: boolean; error: { disposition: string } };
    assert.equal(replayBody.ok, false); assert.equal(replayBody.error.disposition, "uncertain");
    assert.deepEqual(await client.client.getCommand({ requestKey }), original);
    // The initial transport budget is retained while the default is resolved.
    const epoch = observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    const store = new SQLiteStore(databasePath, { coordinatorEpoch: epoch });
    try { store.commit(batch("default-pointer-fixture", [write("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)",
      ["agent", ref.id, ref.version, 1, { json: { fixture: true } }, 1])])); } finally { store.close(); }
    const defaultResponse = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID, binding: client.binding, method: "client.submit", params: { requestKey: "default-submit-window", agent: { id: ref.id }, input: null, config: null } }) });
    const defaultBody = await defaultResponse.json() as { ok: boolean; error: { disposition: string } };
    const defaultCommand = await client.client.getCommand({ requestKey: "default-submit-window" });
    assert.equal(defaultCommand?.status, "rejected"); assert.equal(defaultBody.error.disposition, "rejected");
    assert.equal(observer.query("SELECT id FROM runs").length, 1);
    console.log("T20_HTTP_DEFAULT_SUBMIT_WINDOW", JSON.stringify({ requestKey: "default-submit-window", commandStatus: defaultCommand?.status,
      requestIDBytes: Buffer.byteLength(requestID), refVersionBytes: Buffer.byteLength(ref.version), error: defaultBody.error }));
  } finally { release(); await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});
