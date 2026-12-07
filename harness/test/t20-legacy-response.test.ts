import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:net";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { canonicalJson } from "../src/contract/index.js";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { migrate } from "../src/persistence/migrations.js";
import { SQLiteStore } from "../src/persistence/index.js";

for (const existingWatermark of [false, true]) test(`T20 ${existingWatermark ? "an existing low watermark" : "a pre-watermark upgrade"} preserves the old version pointer`, { timeout: 60_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-legacy-pointer-"));
  const databasePath = join(directory, "db.sqlite");
  const old = new DatabaseSync(databasePath);
  migrate(old, existingWatermark ? 23 : 21);
  old.prepare("INSERT INTO definition_catalog(kind,id,version,registered_at) VALUES('agent','test.agent','1',0)").run();
  const evidence = "界".repeat(2000);
  old.prepare("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES('agent','test.agent','1',1,?,0)").run(JSON.stringify(evidence));
  if (existingWatermark) old.prepare("UPDATE response_limit_watermark SET bytes=1024 WHERE singleton=1").run();
  old.close();
  const auth = new StaticAuthentication([{ token: "client-token", grant: { principalID: "alice", roles: ["client"], operations: ["client.getVersion"], definitions: [{ kind: "agent", id: "test.agent" }] } }]);
  const options = { databasePath, authentication: auth, limits: { maxResponseBytes: 1024, maxValueBytes: 128 } };
  let service = await startCoordinator(options);
  let client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "client-token" });
  t.after(async () => { await client.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const info = await client.getInfo();
  const value = await client.client.getVersion({ kind: "agent", id: "test.agent" });
  assert.equal(value.evidence, evidence);
  assert.equal(value.revision, 1);
  assert(info.maxResponseBytes > Buffer.byteLength(JSON.stringify(value), "utf8"));
  await client.close(); await service.close();
  service = await startCoordinator(options);
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "client-token" });
  assert.deepEqual(await client.client.getVersion({ kind: "agent", id: "test.agent" }), value);
  t.diagnostic(JSON.stringify({ existingWatermark, kind: "agent", id: "test.agent", version: value.ref?.version,
    evidenceBytes: Buffer.byteLength(JSON.stringify(evidence)), responseLimit: info.maxResponseBytes, valueLimit: info.maxValueBytes }));
});

test("T20 existing low watermark preserves long command keys and their original rejected receipt", { timeout: 60_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-legacy-command-"));
  const databasePath = join(directory, "db.sqlite");
  const old = new DatabaseSync(databasePath);
  migrate(old, 23);
  old.prepare("UPDATE response_limit_watermark SET bytes=1024 WHERE singleton=1").run();
  const requestKey = `key-${"界".repeat(2000)}`;
  const request = { requestKey, agent: { id: "test.agent", version: "1" }, input: null, config: null };
  const error = { code: "INVALID_ARGUMENT", message: "old rejection", disposition: "rejected", details: null, retryAfterMs: null };
  old.prepare("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run("alice", requestKey, "submit", canonicalJson(request), "old", "rejected", null, JSON.stringify(error), 0, 0);
  old.close();
  const auth = new StaticAuthentication([{ token: "client-token", grant: { principalID: "alice", roles: ["client"], operations: ["client.getCommand"], definitions: [{ kind: "agent", id: "test.agent" }] } }]);
  const options = { databasePath, authentication: auth, limits: { maxResponseBytes: 1024, maxValueBytes: 128 } };
  let service = await startCoordinator(options);
  let client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "client-token" });
  t.after(async () => { await client.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const info = await client.getInfo();
  const command = await client.client.getCommand({ requestKey });
  assert.equal(command?.requestKey, requestKey);
  assert.deepEqual(command?.error, error);
  assert.equal(command?.status, "rejected");
  await client.close(); await service.close();
  service = await startCoordinator(options);
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "client-token" });
  assert.deepEqual(await client.client.getCommand({ requestKey }), command);
  t.diagnostic(JSON.stringify({ keyBytes: Buffer.byteLength(requestKey), status: command?.status, responseLimit: info.maxResponseBytes }));
});

test("T20 compatibility scan yields and detects a record enlarged behind its cursor before fencing", { timeout: 60_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-floor-race-"));
  const databasePath = join(directory, "db.sqlite");
  const old = new DatabaseSync(databasePath);
  migrate(old, 23);
  old.prepare("UPDATE response_limit_watermark SET bytes=1024 WHERE singleton=1").run();
  const insert = old.prepare("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES('agent',?,'1',1,'null',0)");
  old.exec("BEGIN");
  for (let i = 0; i < 400; i++) insert.run(`a${i.toString().padStart(4, "0")}`);
  old.exec("COMMIT");
  const auth = new StaticAuthentication([{ token: "client-token", grant: { principalID: "alice", roles: ["client"], operations: ["client.getVersion"], definitions: [{ kind: "agent", id: "*" }] } }]);
  const options = { databasePath, authentication: auth, limits: { maxResponseBytes: 1024 } };
  const starting = startCoordinator(options);
  let yielded = false;
  const large = "界".repeat(4000);
  const changed = new Promise<void>(resolve => setImmediate(() => {
    yielded = true;
    old.prepare("UPDATE version_pointers SET evidence_json=? WHERE kind='agent' AND id='a0000'").run(JSON.stringify(large));
    resolve();
  }));
  await changed;
  await assert.rejects(starting, error => (error as { info?: { code?: string } }).info?.code === "STATE_CONFLICT");
  assert(yielded);
  old.close();
  const service = await startCoordinator(options);
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "client-token" });
  t.after(async () => { await client.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const pointer = await client.client.getVersion({ kind: "agent", id: "a0000" });
  assert.equal(pointer.evidence, large);
  t.diagnostic(JSON.stringify({ pointerCount: 400, changedID: "a0000", evidenceBytes: Buffer.byteLength(JSON.stringify(large)), firstStartup: "STATE_CONFLICT", secondLimit: (await client.getInfo()).maxResponseBytes }));
});

test("T20 coordinator keeps the endpoint gated while the post-fence compatibility scan yields", { timeout: 60_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-floor-gate-"));
  const databasePath = join(directory, "db.sqlite");
  const old = new DatabaseSync(databasePath);
  migrate(old, 23);
  const insert = old.prepare("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES('agent',?,'1',1,'null',0)");
  old.exec("BEGIN");
  for (let i = 0; i < 20_000; i++) insert.run(`a${i.toString().padStart(5, "0")}`);
  old.exec("COMMIT"); old.close();
  const auth = new StaticAuthentication([{ token: "client-token", grant: { principalID: "alice", roles: ["client"], operations: [], definitions: [] } }]);
  const probeServer = createServer();
  probeServer.listen(0, "127.0.0.1"); await once(probeServer, "listening");
  const port = (probeServer.address() as { port: number }).port;
  await new Promise<void>(resolve => probeServer.close(() => resolve()));
  const probeAbort = new AbortController();
  t.after(() => probeAbort.abort());
  let probe: Promise<unknown> | undefined;
  const claim = SQLiteStore.prototype.claimAuthority;
  t.mock.method(SQLiteStore.prototype, "claimAuthority", function (this: SQLiteStore) {
    const result = claim.call(this);
    probe = fetch(`http://127.0.0.1:${port}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer client-token" }, signal: AbortSignal.any([probeAbort.signal, AbortSignal.timeout(10_000)]),
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "activation-probe", binding: null, method: "session.getInfo", params: {} }) }).then(response => response.json()).catch((error: unknown) => error);
    return result;
  });
  let service: Awaited<ReturnType<typeof startCoordinator>> | undefined;
  t.after(async () => { probeAbort.abort(); if (service) await service.close(); rmSync(directory, { recursive: true, force: true }); });
  service = await startCoordinator({ databasePath, port, authentication: auth });
  assert(probe);
  // Startup refuses the socket instead of reporting a lost lease. The rejection
  // is captured immediately so it cannot keep the process alive.
  assert.ok(await probe instanceof TypeError);
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "client-token" });
  assert.equal((await session.getInfo()).principalID, "alice");
  await session.close();
  t.diagnostic(JSON.stringify({ pointerCount: 20000, postClaimProbe: "transport-unavailable", handshakeAfterActivation: "alice" }));
});
