import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { connectHarness, startCoordinator } from "../src/bootstrap.js";
import { HarnessError } from "../src/index.js";
import { harnessError, type DomainInfo, type Json, type RPCResponse, type RunView } from "../src/contract/index.js";
import { createQueryHandler } from "../src/execution/index.js";
import { startRPCServer, StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { authentication, credentials, grant, run, seedConnection } from "./fixtures/connection.js";

function rejected(code: string) {
  return (error: unknown): boolean => {
    assert(error instanceof HarnessError);
    assert.equal(error.info.code, code);
    assert.equal(error.info.disposition, "rejected");
    return true;
  };
}

function database(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "harness-authority-test-"));
  t.after(() => {
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert(basename(directory).startsWith("harness-authority-test-"));
    rmSync(directory, { recursive: true, force: true });
  });
  const path = join(directory, "harness.sqlite");
  seedConnection(path);
  return path;
}

function epoch(store: SQLiteStore): number {
  return store.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
}

function record(store: SQLiteStore, operationID: string): void {
  assert.equal(store.commit({ operationID, kind: "authority-test", subjectID: "coordinator",
    request: { purpose: operationID }, writes: [], evidence: null, result: null }).operationID, operationID);
}

function publishedInfo(domainID: string): Omit<DomainInfo, "principalID"> {
  return { domainID, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
    defaultLimits: run().limits, maxPayloadBytes: 1_048_576, maxValueBytes: 262_144,
    maxFrameBytes: 1_048_576, maxResponseBytes: 4_194_304, maxPageSize: 100 };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function listen(server: Server, port = 0): Promise<number> {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

test("invalid coordinator limits and port do not fence the running coordinator", async t => {
  const path = database(t);
  const service = await startCoordinator({ databasePath: path, authentication: authentication() });
  const observer = new SQLiteStore(path, { readOnly: true });
  const before = epoch(observer);
  const attached = new SQLiteStore(path, { coordinatorEpoch: before });
  try {
    for (const options of [{ limits: { maxResponseBytes: 0 } }, { port: -1 }]) {
      await assert.rejects(startCoordinator({ databasePath: path, authentication: authentication(), ...options }), rejected("INVALID_ARGUMENT"));
      assert.equal(epoch(observer), before);
      record(attached, options.port === -1 ? "after-invalid-port" : "after-invalid-limits");
    }
  } finally { attached.close(); observer.close(); await service.close(); }
});

test("an occupied listener port does not acquire coordinator authority", async t => {
  const path = database(t);
  const service = await startCoordinator({ databasePath: path, authentication: authentication() });
  const observer = new SQLiteStore(path, { readOnly: true });
  const before = epoch(observer);
  const attached = new SQLiteStore(path, { coordinatorEpoch: before });
  const occupied = createServer();
  try {
    const port = await listen(occupied);
    await assert.rejects(startCoordinator({ databasePath: path, authentication: authentication(), port }));
    assert.equal(epoch(observer), before);
    record(attached, "after-occupied-port");
  } finally { await closeServer(occupied); attached.close(); observer.close(); await service.close(); }
});

test("takeover fences the old RPC endpoint while the new endpoint and observer read current data", async t => {
  const path = database(t);
  const oldService = await startCoordinator({ databasePath: path, authentication: authentication() });
  const observer = new SQLiteStore(path, { readOnly: true });
  const before = epoch(observer);
  const oldSession = await connectHarness({ endpoint: oldService.endpoint, tokenProvider: () => "alice-token" });
  let replacement: Awaited<ReturnType<typeof startCoordinator>> | undefined;
  let currentSession: Awaited<ReturnType<typeof connectHarness>> | undefined;
  let writer: SQLiteStore | undefined;
  try {
    replacement = await startCoordinator({ databasePath: path,
      authentication: new StaticAuthentication(credentials().filter(entry => entry.token !== "alice-token")) });
    const currentEpoch = epoch(observer);
    assert.equal(currentEpoch, before + 1);
    writer = new SQLiteStore(path, { coordinatorEpoch: currentEpoch });
    const original = run();
    const updated: RunView = { ...original, revision: original.revision + 1, updatedAt: 300,
      continuation: { ...original.continuation, state: { marker: "post-takeover-authority-test" } } };
    writer.commit({ operationID: "post-takeover-authority-test", kind: "authority-test", subjectID: updated.id,
      request: { principalID: "alice", expectedRevision: original.revision, view: updated as unknown as Json },
      writes: [{ sql: "UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?",
        params: [updated.revision, { json: updated as unknown as Json }, updated.id, original.revision], expectChanges: 1 }],
      evidence: null, result: null });

    await assert.rejects(connectHarness({ endpoint: replacement.endpoint, tokenProvider: () => "alice-token" }), rejected("UNAUTHENTICATED"));
    await assert.rejects(oldSession.client.getRun({ runID: original.id }), rejected("EXECUTION_FENCED"));
    await assert.rejects(oldSession.getInfo(), rejected("EXECUTION_FENCED"));
    await assert.rejects(connectHarness({ endpoint: oldService.endpoint, tokenProvider: () => "alice-token" }), rejected("EXECUTION_FENCED"));

    currentSession = await connectHarness({ endpoint: replacement.endpoint, tokenProvider: () => "all-admin-token" });
    assert.deepEqual(await currentSession.client.getRun({ runID: updated.id }), updated);
    assert.equal(JSON.parse(observer.query("SELECT snapshot_json FROM runs WHERE id=?", [updated.id])[0]!.snapshot_json as string).revision, updated.revision);
    assert.equal(epoch(observer), currentEpoch);
  } finally {
    await currentSession?.close(); await oldSession.close(); writer?.close(); observer.close();
    await replacement?.close(); await oldService.close();
  }
});

test("takeover while the request body is arriving is fenced before dispatch", { timeout: 10_000 }, async t => {
  const path = database(t);
  const store = new SQLiteStore(path);
  let authenticated!: () => void;
  const admission = new Promise<void>(resolve => { authenticated = resolve; });
  class AdmissionAuthentication extends StaticAuthentication {
    override authenticate(token: string) {
      const principal = super.authenticate(token);
      authenticated();
      return principal;
    }
  }
  const domainInfo = publishedInfo(store.domainID);
  let dispatched = 0;
  const handler = createQueryHandler(store);
  const server = await startRPCServer({ domainInfo, authentication: new AdmissionAuthentication(credentials()),
    assertAuthority: () => store.assertAuthority(),
    handle(request, principal) { dispatched++; return handler(request, principal); } });
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: "body-takeover", method: "client.getRun",
    binding: { domainID: store.domainID, principalID: "alice" }, params: { runID: "alice-root" } });
  let incoming!: ReturnType<typeof httpRequest>;
  const result = new Promise<RPCResponse<"client.getRun">>((resolve, reject) => {
    incoming = httpRequest(new URL("/v1/rpc", server.endpoint), { method: "POST", headers: {
      "content-type": "application/json", authorization: "Bearer alice-token", "content-length": Buffer.byteLength(body),
    } }, response => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    incoming.on("error", reject);
  });
  let replacement: SQLiteStore | undefined;
  try {
    incoming.write(body.slice(0, 1));
    await admission;
    replacement = new SQLiteStore(path);
    incoming.end(body.slice(1));
    const response = await result;
    assert.equal(response.ok, false);
    if (response.ok) assert.fail("The old endpoint dispatched a body completed after takeover");
    assert.equal(response.error.code, "EXECUTION_FENCED");
    assert.equal(response.error.disposition, "rejected");
    assert.equal(dispatched, 0);
  } finally { incoming.destroy(); replacement?.close(); await server.close(); store.close(); }
});

test("a read-only handler paused across takeover cannot return data from the old endpoint", async t => {
  const path = database(t);
  const store = new SQLiteStore(path);
  let entered!: () => void;
  let release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  const handler = createQueryHandler(store);
  const server = await startRPCServer({ domainInfo: publishedInfo(store.domainID), authentication: authentication(),
    assertAuthority: () => store.assertAuthority(),
    async handle(request, principal) {
      const result = handler(request, principal);
      entered();
      await paused;
      return result;
    } });
  const session = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" });
  let replacement: SQLiteStore | undefined;
  try {
    const rejectedRead = assert.rejects(session.client.getRun({ runID: "alice-root" }), rejected("EXECUTION_FENCED"));
    await reading;
    replacement = new SQLiteStore(path);
    release();
    await rejectedRead;
  } finally { release(); await session.close(); replacement?.close(); await server.close(); store.close(); }
});

test("a prepared listener rejects handshakes until the deferred store claims authority", async t => {
  const path = database(t);
  const observer = new SQLiteStore(path, { readOnly: true });
  const before = epoch(observer);
  const store = new SQLiteStore(path, { deferAuthority: true });
  const server = await startRPCServer({ domainInfo: publishedInfo(store.domainID), authentication: authentication(),
    assertAuthority: () => store.assertAuthority(), handle: createQueryHandler(store) });
  let session: Awaited<ReturnType<typeof connectHarness>> | undefined;
  try {
    assert.equal(store.coordinatorEpoch, 0);
    assert.equal(epoch(observer), before);
    await assert.rejects(connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" }), rejected("EXECUTION_FENCED"));
    const denied = await fetch(`${server.endpoint}/v1/rpc`, { method: "POST", headers: {
      "content-type": "application/json", authorization: "Bearer alice-token",
    }, body: JSON.stringify({ protocolVersion: "harness/1", requestID: "prepared-listener-info",
      binding: { domainID: store.domainID, principalID: "alice" }, method: "session.getInfo", params: {} }) });
    const envelope = await denied.json() as RPCResponse<"session.getInfo">;
    assert.equal(envelope.ok, false);
    if (envelope.ok) assert.fail("The prepared listener returned domain information before activation");
    assert.equal(envelope.error.code, "EXECUTION_FENCED");
    assert.equal(envelope.error.disposition, "rejected");
    assert.equal(epoch(observer), before);

    assert.equal(store.claimAuthority(), before + 1);
    session = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" });
    assert.equal((await session.getInfo()).domainID, store.domainID);
    assert.deepEqual(await session.client.getRun({ runID: "alice-root" }), run());
    assert.equal(epoch(observer), before + 1);
  } finally { await session?.close(); await server.close(); store.close(); observer.close(); }
});

test("the transport preserves a known mutation receipt instead of rejecting it after authority changes", async () => {
  let authoritative = true;
  let committed = 0;
  const receipt = { runID: "committed-run", acceptedAt: 100, agent: { id: "test.agent", version: "1" } };
  const server = await startRPCServer({ domainInfo: publishedInfo("mutation-transport-domain"),
    authentication: new StaticAuthentication([{ token: "alice-token", grant: grant("alice", { operations: ["client.submit"] }) }]),
    assertAuthority() { if (!authoritative) throw harnessError("EXECUTION_FENCED", "Coordinator is no longer authoritative"); },
    handle(request) {
      assert.equal(request.method, "client.submit");
      committed++;
      authoritative = false;
      return receipt;
    } });
  const session = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" });
  try {
    assert.deepEqual(await session.client.submit({ requestKey: "known-mutation-result", agent: receipt.agent, input: null, config: null }), receipt);
    assert.equal(committed, 1);
    await assert.rejects(session.getInfo(), rejected("EXECUTION_FENCED"));
  } finally { await session.close(); await server.close(); }
});

test("failed authority activation closes the prepared listener without rolling the epoch back", async t => {
  const path = database(t);
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE domain SET coordinator_epoch=? WHERE singleton=1").run(Number.MAX_SAFE_INTEGER);
  raw.close();
  const observer = new SQLiteStore(path, { readOnly: true });
  const reservation = createServer();
  const port = await listen(reservation);
  await closeServer(reservation);
  try {
    await assert.rejects(startCoordinator({ databasePath: path, authentication: authentication(), port }));
    assert.equal(epoch(observer), Number.MAX_SAFE_INTEGER);
    const available = createServer();
    try { assert.equal(await listen(available, port), port); }
    finally { await closeServer(available); }
  } finally { observer.close(); }
});
