import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, Server, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import type { DomainInfo, ErrorCode, RPCRequest, SessionBinding } from "../src/contract/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { action, authentication, credentials, grant, run, seedConnection } from "./fixtures/connection.js";

const rejectCode = (code: ErrorCode, disposition = "rejected") => (error: unknown): boolean => {
  assert(error instanceof HarnessError);
  assert.equal(error.info.code, code);
  assert.equal(error.info.disposition, disposition);
  return true;
};
async function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "harness-connection-"));
  const databasePath = join(directory, "harness.sqlite");
  seedConnection(databasePath);
  const auth = authentication();
  const service = await startCoordinator({ databasePath, authentication: auth });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => {
    await session.close();
    observer.close();
    await service.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { ...service, service, directory, databasePath, auth, observer, session };
}
async function raw(endpoint: string, token: string | null, body: unknown) {
  const response = await fetch(`${endpoint}/v1/rpc`, {
    method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as { ok: boolean; error?: { code: string; disposition: string }; binding: SessionBinding | null } };
}
function request(binding: SessionBinding | null, method = "session.getInfo", params: object = {}) {
  return { protocolVersion: "harness/1", requestID: "raw-request", binding, method, params };
}

test("T03 one SDK Session reuses the coordinator connection across successful and rejected RPCs", async t => {
  let connections = 0, requests = 0;
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, "listen", function(this: Server, ...args: unknown[]) {
    this.on("connection", () => { connections++; });
    this.on("request", () => { requests++; });
    return Reflect.apply(listen, this, args);
  });
  const { session } = await setup(t);
  for (let index = 0; index < 10; index++) {
    assert.equal((await session.getInfo()).principalID, "alice");
    assert.equal((await session.client.getRun({ runID: "alice-root" })).id, "alice-root");
    await assert.rejects(session.client.getRun({ runID: "absent" }), rejectCode("NOT_FOUND"));
  }
  assert.equal(requests, 31, "one handshake and thirty RPCs arrive without retries");
  assert.equal(connections, 1, "the real coordinator must allow the SDK to retain its connection");
});

test("T03 independent consumer imports the package and reads a real coordinator database over HTTP", { timeout: 15_000 }, async t => {
  const { endpoint, directory } = await setup(t);
  const consumerProject = join(directory, "external-consumer");
  const installedPackage = join(consumerProject, "node_modules", "@dreamweaver_ai", "agent");
  mkdirSync(installedPackage, { recursive: true });
  writeFileSync(join(consumerProject, "package.json"), JSON.stringify({ name: "independent-harness-consumer", private: true, type: "module" }));
  cpSync(fileURLToPath(new URL("../../package.json", import.meta.url)), join(installedPackage, "package.json"));
  cpSync(fileURLToPath(new URL("../../dist/", import.meta.url)), join(installedPackage, "dist"), { recursive: true });
  writeFileSync(join(consumerProject, "consumer.mjs"), readFileSync(new URL("./consumer/runtime.ts", import.meta.url), "utf8"));
  const result = await promisify(execFile)(process.execPath, ["consumer.mjs", endpoint], {
    cwd: consumerProject, windowsHide: true, timeout: 10_000,
  });
  const evidence = JSON.parse(result.stdout);
  assert.equal(evidence.consumer, "@dreamweaver_ai/agent/harness");
  assert.equal(evidence.runID, "alice-root");
  assert.equal(evidence.principalID, "alice");
  assert.equal(evidence.consumerProject, consumerProject);
  assert.equal(evidence.privatePathsBlocked, true);
  assert.notEqual(evidence.pid, process.pid);
});

test("T03 queries return durable views, principal-scoped command states and contract absence semantics", async t => {
  const { session, endpoint } = await setup(t);
  assert.deepEqual(await session.client.getRun({ runID: "alice-root" }), run());
  assert.deepEqual(await session.client.getRun({ runID: "alice-child" }), run("alice-child", "alice-root", "agent-parent"));
  assert.deepEqual(await session.client.getAction({ actionID: "alice-action" }), action());
  assert.deepEqual(await session.client.getRunByRequestKey({ requestKey: "submit-shared" }), run());
  const command = await session.client.getCommand({ requestKey: "submit-shared" });
  assert.deepEqual(command, { requestKey: "submit-shared", operation: "submit", status: "applied", result: { runID: "alice-root", acceptedAt: 100, agent: { id: "test.agent", version: "1" } }, error: null, createdAt: 100, updatedAt: 100 });
  assert.equal((await session.client.getCommand({ requestKey: "cancel-key" }))?.status, "pending");
  assert.equal((await session.client.getCommand({ requestKey: "rejected-key" }))?.error?.code, "INVALID_ARGUMENT");
  await assert.rejects(session.client.getRunByRequestKey({ requestKey: "cancel-key" }), rejectCode("REQUEST_CONFLICT"));
  assert.equal(await session.client.getRunByRequestKey({ requestKey: "absent" }), null);
  assert.equal(await session.client.getRunByRequestKey({ requestKey: "rejected-key" }), null);
  assert.equal(await session.client.getCommand({ requestKey: "absent" }), null);
  await assert.rejects(session.client.getRun({ runID: "absent" }), rejectCode("NOT_FOUND"));
  await assert.rejects(session.client.getAction({ actionID: "absent" }), rejectCode("NOT_FOUND"));
  assert.deepEqual(await session.client.getVersion({ kind: "agent", id: "test.agent" }), { kind: "agent", id: "test.agent", ref: { id: "test.agent", version: "1" }, revision: 4, evidence: { evaluation: "fixture-accepted" }, updatedAt: 180 });
  assert.deepEqual(await session.client.getVersion({ kind: "capacity", id: "test.echo" }), { kind: "capacity", id: "test.echo", ref: null, revision: 0, evidence: null, updatedAt: null });
  const bob = await connectHarness({ endpoint, tokenProvider: () => "bob-token" });
  try { assert.equal((await bob.client.getRunByRequestKey({ requestKey: "submit-shared" }))?.id, "bob-root"); }
  finally { await bob.close(); }
  assert.deepEqual((await session.client.listActions({ runID: "alice-root" })).items.map(item => item.id), ["alice-action", "agent-parent"]);
  assert.deepEqual(await session.client.getHistory({ subject: { kind: "run", runID: "alice-root" } }), { items: [], nextCursor: null });
});

test("T03 HTTP rejects incompatible protocol, wrong domain/principal binding and malformed envelopes", async t => {
  const { endpoint, session } = await setup(t);
  for (const binding of [{ ...session.binding, domainID: "another-domain" }, { ...session.binding, principalID: "bob" }]) {
    const response = await raw(endpoint, "alice-token", request(binding, "client.getRun", { runID: "alice-root" }));
    assert.equal(response.body.error?.code, "SESSION_MISMATCH");
    assert.equal(response.body.error?.disposition, "rejected");
  }
  const version = await raw(endpoint, "alice-token", { ...request(null), protocolVersion: "harness/2" });
  assert.equal(version.status, 426);
  assert.equal(version.body.error?.code, "PROTOCOL_MISMATCH");
  const missingBinding = await raw(endpoint, "alice-token", request(null, "client.getRun", { runID: "alice-root" }));
  assert.equal(missingBinding.body.error?.code, "INVALID_ARGUMENT");
  for (const body of [
    { ...request(session.binding), injected: true },
    request(session.binding, "client.getRun", { runID: "alice-root", principalID: "bob" }),
    request(session.binding, "worker.claim", {}),
    '{"protocolVersion":"harness/1","protocolVersion":"harness/1"}',
  ]) {
    const response = await raw(endpoint, "alice-token", body);
    assert.equal(response.body.error?.code, "INVALID_ARGUMENT");
    assert.equal(response.body.error?.disposition, "rejected");
  }
});

test("T03 credentials, roles, operation grants, definition versions and root ownership are independently enforced", async t => {
  const { endpoint, session } = await setup(t);
  await assert.rejects(connectHarness({ endpoint, tokenProvider: () => "unknown-token" }), rejectCode("UNAUTHENTICATED"));
  const unauthenticated = await raw(endpoint, null, request(null));
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.body.error?.code, "UNAUTHENTICATED");
  await assert.rejects(session.client.getRun({ runID: "bob-root" }), rejectCode("FORBIDDEN"));
  for (const token of ["worker-token", "operation-denied-token", "definition-denied-token", "wrong-version-token", "unscoped-admin-token"]) {
    const denied = await connectHarness({ endpoint, tokenProvider: () => token });
    try { await assert.rejects(denied.client.getRun({ runID: "alice-root" }), rejectCode("FORBIDDEN")); }
    finally { await denied.close(); }
  }
  const response = await raw(endpoint, "worker-token", request(session.binding, "client.getAction", { actionID: "alice-action" }));
  assert.equal(response.status, 403);
  await assert.rejects(session.admin.resumeRun({ requestKey: "unauthorized-admin", runID: "alice-root", expectedRevision: 2, evidence: { reason: "fixture" } }), rejectCode("FORBIDDEN"));
});

test("T03 admin task scope never confers other principals' command keys, cursors or domain adoption", async t => {
  const { endpoint, auth } = await setup(t);
  const admin = await connectHarness({ endpoint, tokenProvider: () => "admin-token" });
  const global = await connectHarness({ endpoint, tokenProvider: () => "all-admin-token" });
  try {
    assert.equal((await admin.client.getRun({ runID: "alice-root" })).id, "alice-root");
    assert.equal((await admin.client.getAction({ actionID: "alice-action" })).id, "alice-action");
    await assert.rejects(admin.client.getRun({ runID: "bob-root" }), rejectCode("FORBIDDEN"));
    assert.equal((await global.client.getRun({ runID: "bob-root" })).id, "bob-root");
    assert.equal(await admin.client.getCommand({ requestKey: "submit-shared" }), null);
    assert.equal(await admin.client.getRunByRequestKey({ requestKey: "submit-shared" }), null);
    assert.equal(await global.client.getCommand({ requestKey: "submit-shared" }), null);
    assert.equal(await global.client.getRunByRequestKey({ requestKey: "submit-shared" }), null);
    await assert.rejects(admin.client.listActions({ runID: "alice-root", cursor: "foreign-principal-cursor" }), rejectCode("INVALID_ARGUMENT"));
    assert.equal((await admin.client.getVersion({ kind: "agent", id: "test.agent" })).revision, 4);
    await assert.rejects(admin.client.submit({ requestKey: "admin-has-no-business-principal", agent: { id: "test.agent", version: "1" }, input: null, config: null }), rejectCode("FORBIDDEN"));
    await assert.rejects(admin.admin.adoptVersion({ requestKey: "no-domain-permission", kind: "agent", ref: { id: "test.agent", version: "1" }, expectedRevision: 4, evidence: { reason: "fixture" } }), rejectCode("FORBIDDEN"));
    await assert.rejects(admin.client.getCommand({ requestKey: "adopt-key" }), rejectCode("FORBIDDEN"));
    auth.replace(credentials().map(entry => entry.token === "admin-token" ? { ...entry, grant: { ...entry.grant, domainVersion: true } } : entry));
    assert.equal((await admin.client.getCommand({ requestKey: "adopt-key" }))?.operation, "adoptVersion");
    await assert.rejects(admin.admin.adoptVersion({ requestKey: "still-unavailable", kind: "agent", ref: { id: "test.agent", version: "1" }, expectedRevision: 4, evidence: { reason: "fixture" } }), rejectCode("VERSION_UNAVAILABLE"));
  } finally { await admin.close(); await global.close(); }
});

test("T03 each request rechecks active credentials and grants while SessionBinding stays fixed", async t => {
  const { endpoint, auth } = await setup(t);
  let token = "alice-token";
  const session = await connectHarness({ endpoint, tokenProvider: () => token });
  try {
    const binding = { ...session.binding };
    token = "bob-token";
    await assert.rejects(session.getInfo(), rejectCode("SESSION_MISMATCH"));
    assert.deepEqual(session.binding, binding);
    token = "alice-token";
    auth.replace(credentials().map(entry => entry.token === token ? { token, grant: grant("alice", { definitions: [] }) } : entry));
    await assert.rejects(session.client.getRun({ runID: "alice-root" }), rejectCode("FORBIDDEN"));
    await assert.rejects(session.client.getAction({ actionID: "alice-action" }), rejectCode("FORBIDDEN"));
    await assert.rejects(session.client.getCommand({ requestKey: "submit-shared" }), rejectCode("FORBIDDEN"));
    auth.replace(credentials().filter(entry => entry.token !== token));
    await assert.rejects(session.client.getRun({ runID: "alice-root" }), rejectCode("UNAUTHENTICATED"));
    auth.replace([...credentials(), { token: "refreshed-alice-token", grant: grant("alice") }]);
    token = "refreshed-alice-token";
    assert.equal((await session.client.getRun({ runID: "alice-root" })).id, "alice-root");
    assert.deepEqual(session.binding, binding);
  } finally { await session.close(); }
});

test("T03 connecting, querying and closing sessions preserve coordinator epoch and Run business state", async t => {
  const { endpoint, observer, session } = await setup(t);
  const beforeEpoch = observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch;
  const beforeRuns = observer.query("SELECT * FROM runs ORDER BY id");
  const beforeHistory = observer.query("SELECT * FROM history ORDER BY sequence");
  for (let index = 0; index < 3; index++) {
    const connection = await connectHarness({ endpoint, tokenProvider: () => "alice-token" });
    assert.equal((await connection.getInfo()).domainID, session.binding.domainID);
    await connection.client.getRun({ runID: "alice-root" });
    await connection.client.getAction({ actionID: "alice-action" });
    assert.deepEqual(await connection.close(), { stopped: true, remainingRunIDs: [], remainingActionIDs: [] });
    assert.deepEqual(await connection.close(), { stopped: true, remainingRunIDs: [], remainingActionIDs: [] });
    await assert.rejects(connection.getInfo(), rejectCode("NODE_STATE_INVALID"));
  }
  assert.equal(observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, beforeEpoch);
  assert.deepEqual(observer.query("SELECT * FROM runs ORDER BY id"), beforeRuns);
  assert.deepEqual(observer.query("SELECT * FROM history ORDER BY sequence"), beforeHistory);
  assert.equal((await session.client.getRun({ runID: "alice-root" })).lifecycle, "suspended");
});

async function faultServer(t: TestContext, info: DomainInfo, fault: (request: IncomingMessage, response: ServerResponse, envelope: RPCRequest) => void) {
  const server = createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    const envelope = JSON.parse(body) as RPCRequest;
    if (envelope.binding === null) {
      outgoing.setHeader("content-type", "application/json");
      outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: envelope.requestID, binding: { domainID: info.domainID, principalID: info.principalID }, ok: true, result: info }));
    } else { fault(incoming, outgoing, envelope); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return `http://127.0.0.1:${address.port}`;
}

test("T03 valid error envelopes stay rejected while lost, malformed and uncorrelated responses are uncertain", async t => {
  const { session } = await setup(t);
  const info = await session.getInfo();
  let scenario = "rejected";
  const endpoint = await faultServer(t, info, (_request, response, envelope) => {
    const reply = { protocolVersion: "harness/1", requestID: envelope.requestID, binding: session.binding, ok: false,
      error: { code: "NOT_FOUND", message: "Fixture rejection", disposition: "rejected", details: null, retryAfterMs: null } };
    if (scenario === "disconnect") { response.destroy(); return; }
    if (scenario === "malformed") { response.end("not-json"); return; }
    if (scenario === "bom") { response.end(`\uFEFF${JSON.stringify(reply)}`); return; }
    if (scenario === "no-envelope") { response.end(JSON.stringify({ error: "opaque gateway failure" })); return; }
    if (scenario === "wrong-request") reply.requestID = "unrelated-request";
    if (scenario === "wrong-binding") reply.binding = { ...session.binding, principalID: "unrelated-principal" };
    if (scenario === "no-request") Object.assign(reply, { requestID: null });
    if (scenario === "wrong-http-status") response.statusCode = 401;
    if (scenario === "unauthenticated") {
      response.statusCode = 401;
      Object.assign(reply, { requestID: null, binding: null, error: { ...reply.error, code: "UNAUTHENTICATED" } });
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(reply));
  });
  const connection = await connectHarness({ endpoint, tokenProvider: () => "alice-token" });
  try {
    await assert.rejects(connection.client.getRun({ runID: "missing" }), rejectCode("NOT_FOUND"));
    scenario = "unauthenticated";
    await assert.rejects(connection.client.getRun({ runID: "missing" }), rejectCode("UNAUTHENTICATED"));
    for (scenario of ["malformed", "bom", "no-envelope", "wrong-request", "wrong-binding", "no-request", "wrong-http-status", "disconnect"]) {
      await assert.rejects(connection.client.getRun({ runID: "missing" }), rejectCode("TRANSPORT_UNCERTAIN", "uncertain"));
    }
  } finally { await connection.close(); }
});

test("T03 pre-send abort is rejected, sent-call timeout is uncertain, and neither cancels persisted Run", async t => {
  const { session, observer } = await setup(t);
  const info = await session.getInfo();
  assert.deepEqual(await session.client.getRun({ runID: "alice-root" }, { timeoutMs: 2_147_483_648 }), run());
  let arrivals = 0;
  const endpoint = await faultServer(t, info, () => { arrivals++; });
  const connection = await connectHarness({ endpoint, tokenProvider: () => "alice-token" });
  const before = observer.query("SELECT snapshot_json FROM runs WHERE id=?", ["alice-root"]);
  try {
    await assert.rejects(connection.client.getRun({ runID: "alice-root" }, { signal: AbortSignal.abort() }), rejectCode("CALL_ABORTED"));
    assert.equal(arrivals, 0);
    await assert.rejects(connection.client.getRun({ runID: "alice-root" }, { timeoutMs: 100 }), rejectCode("TRANSPORT_UNCERTAIN", "uncertain"));
    assert.equal(arrivals, 1);
    assert.deepEqual(observer.query("SELECT snapshot_json FROM runs WHERE id=?", ["alice-root"]), before);
  } finally { await connection.close(); }
});

test("T03 a restarted coordinator retains records and requires the original domain binding", async t => {
  const { service, databasePath, auth, session, observer } = await setup(t);
  const binding = { ...session.binding };
  await service.close();
  await assert.rejects(session.client.getRun({ runID: "alice-root" }), rejectCode("TRANSPORT_UNCERTAIN", "uncertain"));
  const epoch = observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  const restarted = await startCoordinator({ databasePath, authentication: auth });
  const reconnected = await connectHarness({ endpoint: restarted.endpoint, tokenProvider: () => "alice-token" });
  try {
    assert.deepEqual(reconnected.binding, binding);
    assert.deepEqual(await reconnected.client.getRun({ runID: "alice-root" }), run());
    assert.equal(observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epoch + 1);
  } finally { await reconnected.close(); await restarted.close(); }
});
