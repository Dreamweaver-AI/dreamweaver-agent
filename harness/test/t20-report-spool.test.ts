import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { ReportSpool, type SpoolSource } from "../src/capacity/report-spool.js";
import { AsyncReportSpool } from "../src/capacity/report-spool-async.js";
import { createHarnessNode } from "../src/capacity/node.js";
import { connect } from "../src/message/client.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { ManualClock } from "./fixtures/control.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("spool reserves a logical budget, binds identity, and retains committed reports across reopen", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-unit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding = { domainID: "domain", principalID: "worker" };
  const source: SpoolSource = { nodeID: "node-a", incarnation: "old", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
    grant: { kind: "action", subjectID: "action", nodeID: "node-a", incarnation: "old", workerPrincipalID: "worker", epoch: 1, expiresAt: 100, attemptID: "attempt", attemptNumber: 1 } };
  const report = { kind: "report" as const, value: { payload: { kind: "failed", error: { code: "x", message: "x", details: null } }, evidence: null, measurements: [] } };
  const spool = new ReportSpool(directory, 1000, binding, "node-a"), key = spool.reserve(source, 512);
  spool.save(key, source, report);
  assert.throws(() => spool.reserve({ ...source, attemptID: "another" }, 512));
  assert.throws(() => new ReportSpool(directory, 1000, binding, "node-a"));
  spool.close();
  assert.throws(() => new ReportSpool(directory, 1000, { ...binding, principalID: "other" }, "node-a"));
  const reopened = new ReportSpool(directory, 100, binding, "node-a");
  assert.deepEqual(reopened.next(), { key, source, report });
  assert.throws(() => reopened.reserve({ ...source, attemptID: "another" }, 1));
  reopened.remove(key); assert.equal(reopened.next(), null); reopened.close();
});

test("spool lock contention waits in a worker without blocking node timers", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-worker-lock-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding = { domainID: "domain", principalID: "worker" }, owner = new ReportSpool(directory, 1000, binding, "node-a");
  const contender = new AsyncReportSpool(directory, 1000, binding, "node-a");
  let settled = false;
  const opening = contender.validate(binding, "node-a").then(() => { settled = true; }, error => { settled = true; throw error; });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(settled, false, "the lock is still held while the node timer runs");
  await assert.rejects(opening); await assert.rejects(contender.close()); owner.close();
});

for (const damaged of ["{corrupt", "{}", null] as const) test(`invalid retained record (${String(damaged)}) fails validation without deleting the original`, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-corrupt-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding = { domainID: "domain", principalID: "worker" };
  const source: SpoolSource = { nodeID: "node-a", incarnation: "old", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
    grant: { kind: "action", subjectID: "action", nodeID: "node-a", incarnation: "old", workerPrincipalID: "worker", epoch: 1, expiresAt: 100, attemptID: "attempt", attemptNumber: 1 } };
  const spool = new ReportSpool(directory, 1000, binding, "node-a"), key = spool.reserve(source, 512);
  spool.save(key, source, { kind: "report", value: { payload: null, evidence: null, measurements: [] } }); spool.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  raw.prepare("UPDATE reports SET report=? WHERE key=?").run(damaged, key); raw.close();
  const reopened = new ReportSpool(directory, 1000, binding, "node-a");
  await assert.rejects(reopened.validate(binding, "node-a")); reopened.close();
  const check = new DatabaseSync(join(directory, "report-spool.sqlite"));
  assert.equal(check.prepare("SELECT report FROM reports WHERE key=?").get(key)!.report, damaged); check.close();
});

test("worker death after spool commit but before its receipt retains the original report", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-worker-unknown-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding = { domainID: "domain", principalID: "worker" };
  const source: SpoolSource = { nodeID: "node-a", incarnation: "old", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
    grant: { kind: "action", subjectID: "action", nodeID: "node-a", incarnation: "old", workerPrincipalID: "worker", epoch: 1, expiresAt: 100, attemptID: "attempt", attemptNumber: 1 } };
  const report = { kind: "report" as const, value: { payload: { kind: "failed", error: { code: "x", message: "x", details: null } }, evidence: null, measurements: [] } };
  const spool = new AsyncReportSpool(directory, 1000, binding, "node-a");
  await spool.validate(binding, "node-a"); const key = await spool.reserve(source, 512);
  const post = Worker.prototype.postMessage, emit = Worker.prototype.emit;
  let saveID: number | undefined;
  t.mock.method(Worker.prototype, "postMessage", function(this: Worker, value: unknown, ...rest: Parameters<Worker["postMessage"]> extends [unknown, ...infer R] ? R : never) {
    if (value && typeof value === "object" && "method" in value && value.method === "save" && "id" in value && typeof value.id === "number") saveID = value.id;
    return post.call(this, value, ...rest);
  });
  t.mock.method(Worker.prototype, "emit", function(this: Worker, event: string | symbol, ...args: unknown[]) {
    if (event === "message" && saveID !== undefined && args[0] && typeof args[0] === "object" && "id" in args[0] && args[0].id === saveID) {
      void this.terminate(); return true;
    }
    return emit.call(this, event, ...args);
  });
  await assert.rejects(spool.save(key, source, report)); await assert.rejects(spool.close());
  const reopened = new ReportSpool(directory, 1000, binding, "node-a");
  await reopened.validate(binding, "node-a"); assert.deepEqual(reopened.next(), { key, source, report }); reopened.close();
});

test("worker death before the spool write does not invent a durable report", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-worker-before-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding = { domainID: "domain", principalID: "worker" };
  const source: SpoolSource = { nodeID: "node-a", incarnation: "old", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
    grant: { kind: "action", subjectID: "action", nodeID: "node-a", incarnation: "old", workerPrincipalID: "worker", epoch: 1, expiresAt: 100, attemptID: "attempt", attemptNumber: 1 } };
  const report = { kind: "report" as const, value: { payload: { kind: "failed", error: { code: "x", message: "x", details: null } }, evidence: null, measurements: [] } };
  const spool = new AsyncReportSpool(directory, 1000, binding, "node-a");
  await spool.validate(binding, "node-a"); const key = await spool.reserve(source, 512);
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(this: Worker, value: unknown, ...rest: Parameters<Worker["postMessage"]> extends [unknown, ...infer R] ? R : never) {
    if (value && typeof value === "object" && "method" in value && value.method === "save") { void this.terminate(); return; }
    return post.call(this, value, ...rest);
  });
  await assert.rejects(spool.save(key, source, report)); await assert.rejects(spool.close());
  const reopened = new ReportSpool(directory, 1000, binding, "node-a");
  await reopened.validate(binding, "node-a"); assert.equal(reopened.next(), null); reopened.close();
});

test("durable report is recovered under its old source after worker process termination", { timeout: 25000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-process-"));
  const databasePath = join(directory, "coordinator.sqlite"), providerPath = join(directory, "provider.sqlite"), spoolDirectory = join(directory, "node");
  const clock = new ManualClock(1000);
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    node: { clock, sessionTTLms: 2000, assignmentTTLms: 1000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  let rejectReports = true, loseRecoveryAck = true, recoveryFinished = false;
  const requests: Array<{ nodeID: string; incarnation: string; actionID: string; attemptID: string; assignmentID: string; phase: string; report: unknown; observationOnly?: boolean }> = [];
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "claim" && !loseRecoveryAck && requests.filter(item => item.observationOnly === true).length >= 2
        && request.params.actionAvailable === true) recoveryFinished = true;
    if (request.method === "reportAction") {
      requests.push(request.params);
      if (rejectReports) { outgoing.writeHead(413, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: null, binding: null, ok: false,
          error: { code: "LIMIT_EXCEEDED", message: "staging full", details: null, disposition: "rejected", retryAfterMs: null } })); return; }
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined && name !== "host" && name !== "content-length") headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    const text = await response.text();
    if (request.method === "reportAction" && request.params.observationOnly === true && loseRecoveryAck && response.ok) {
      loseRecoveryAck = false; outgoing.destroy(); return;
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(text);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`, children: ChildProcess[] = [];
  const start = (quiet = false) => {
    const child = fork(fileURLToPath(new URL("./fixtures/t20-spool-worker.ts", import.meta.url)), [endpoint, spoolDirectory, providerPath],
      { execArgv: ["--import", "tsx"], windowsHide: true, stdio: ["ignore", "ignore", quiet ? "ignore" : "inherit", "ipc"] });
    children.push(child); return child;
  };
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { rejectReports = false; for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
    await client.close(); observer.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const firstWorker = start();
  await eventually(() => observer.query("SELECT incarnation FROM node_sessions WHERE node_id='node-a' AND state='online'")[0] ?? false, "first worker registered", 5000);
  const run = await client.client.submit({ requestKey: "spool-process", agent: agentRef, input: null, config: null });
  await eventually(() => requests.length > 0, "first complete report persisted before send", 5000);
  const first = requests[0]!;
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [first.actionID])[0]!.n, 0);
  const exited = once(firstWorker, "exit"); firstWorker.kill("SIGKILL"); await exited;
  const conflicting = start(true);
  const [conflictingCode] = await once(conflicting, "exit");
  assert.notEqual(conflictingCode, 0, "a second incarnation cannot replace an unexpired node session");
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [first.actionID])[0]!.n, 0);
  clock.advance(2001);
  rejectReports = false;
  const secondWorker = start();
  const stored = await eventually(() => observer.query("SELECT id,attempt_id,report_json,authority_json FROM action_reports WHERE action_id=?", [first.actionID])[0] ?? false, "old report recovered", 8000);
  assert.equal(stored.attempt_id, first.attemptID); assert.equal(stored.authority_json, null); assert.deepEqual(JSON.parse(stored.report_json as string), first.report);
  const recovered = requests.find(request => request.observationOnly === true);
  assert(recovered); assert.equal(recovered.incarnation, first.incarnation); assert.equal(recovered.attemptID, first.attemptID); assert.deepEqual(recovered.report, first.report);
  await eventually(() => requests.filter(request => request.observationOnly === true).length >= 2, "replay after lost recovery receipt", 5000);
  await eventually(() => recoveryFinished, "acknowledged report releases recovery gate", 5000);
  const observation = await eventually(() => observer.query("SELECT snapshot_json FROM action_observations WHERE source_id=?", [stored.id as string])[0] ?? false, "recovered observation");
  const snapshot = JSON.parse(observation.snapshot_json as string); assert.equal(snapshot.acceptedAsOutcome, false); assert.deepEqual(snapshot.reported, (first.report as { value: unknown }).value);
  const provider = new ExternalEffectStore(providerPath); try { assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1); } finally { provider.close(); }
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [first.actionID])[0]!.n, 1);
  const secondExit = once(secondWorker, "exit"); secondWorker.kill("SIGKILL"); await secondExit;
  const drained = new ReportSpool(spoolDirectory, 1_000_000, { domainID: client.binding.domainID, principalID: "worker" }, "node-a");
  await drained.validate({ domainID: client.binding.domainID, principalID: "worker" }, "node-a"); assert.equal(drained.next(), null); drained.close();
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: first.actionID, attemptID: first.attemptID, oldIncarnation: first.incarnation }));
});

test("insufficient spool quota blocks execute before the independent effect", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-quota-")), databasePath = join(directory, "db.sqlite");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const errors: string[] = [];
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, reportSpool: { directory: join(directory, "node"), maxBytes: 1 }, onError: error => errors.push(error.code) });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    provider.apply(context.actionID, "must-not-run"); return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start(); await client.client.submit({ requestKey: "spool-quota", agent: agentRef, input: null, config: null });
  await eventually(() => errors.includes("LIMIT_EXCEEDED"), "spool quota refusal");
  assert.equal(provider.records().requests.length, 0); assert.equal(provider.records().effects.length, 0);
  const stopped = await node.stop({ mode: "interrupt", timeoutMs: 3000 }); assert.equal(stopped.stopped, true);
});

test("failed local spool write keeps the original report pending through interrupt", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-io-")), databasePath = join(directory, "db.sqlite");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const worker = await connect({ endpoint: service.endpoint, tokenProvider: () => "worker-token" }, createHarnessNode);
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const originalSave = AsyncReportSpool.prototype.save;
  let unavailable = true, calls = 0;
  t.mock.method(AsyncReportSpool.prototype, "save", async function(this: AsyncReportSpool, ...args: Parameters<AsyncReportSpool["save"]>) {
    if (unavailable) throw new Error("injected local EIO");
    return originalSave.apply(this, args);
  });
  t.after(async () => { unavailable = false; await worker.close({ timeoutMs: 2000 }); await client.close(); observer.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const errors: string[] = [];
  const value = { payload: { kind: "failed" as const, error: { code: "EXPECTED", message: "original", details: null } }, evidence: { receipt: "one" }, measurements: [] };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 },
    reportSpool: { directory: join(directory, "node"), maxBytes: 1_000_000 }, onError: error => errors.push(error.code) });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) { calls++; provider.apply(context.actionID, "performed"); return value; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "spool-io", agent: agentRef, input: null, config: null });
  await eventually(() => errors.includes("INTERNAL_ERROR"), "local report write failure");
  const row = observer.query("SELECT id FROM actions WHERE run_id=?", [run.runID])[0]!;
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [row.id as string])[0]!.n, 0);
  const stopped = await node.stop({ mode: "interrupt", timeoutMs: 150 });
  assert.equal(stopped.stopped, false); assert.deepEqual(stopped.remainingActionIDs, [row.id]);
  unavailable = false;
  const stored = await eventually(() => observer.query("SELECT report_json,authority_json FROM action_reports WHERE action_id=?", [row.id as string])[0] ?? false, "spool retry stored original report", 5000);
  assert.equal(stored.authority_json, null); assert.deepEqual(JSON.parse(stored.report_json as string), { kind: "report", value });
  assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1);
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 5000 })).stopped, true);
});

test("closing a session hands its durable unconfirmed report to a new session in the same process", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-close-")), databasePath = join(directory, "db.sqlite"), spoolDirectory = join(directory, "node");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let rejectReports = true;
  const requests: Array<{ actionID: string; attemptID: string; incarnation: string; report: unknown; observationOnly?: boolean }> = [];
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction") {
      requests.push(request.params);
      if (rejectReports) { outgoing.writeHead(413, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: null, binding: null, ok: false,
          error: { code: "LIMIT_EXCEEDED", message: "staging full", details: null, disposition: "rejected", retryAfterMs: null } })); return; }
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined && name !== "host" && name !== "content-length") headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(await response.text());
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const firstWorker = await connectHarness({ endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  let secondWorker: Awaited<ReturnType<typeof connectHarness>> | undefined;
  t.after(async () => { rejectReports = false; await firstWorker.close({ timeoutMs: 1000 }); await secondWorker?.close({ timeoutMs: 1000 }); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  let calls = 0;
  const setup = (session: Awaited<ReturnType<typeof connectHarness>>) => {
    const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, reportSpool: { directory: spoolDirectory, maxBytes: 1_000_000 } });
    node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) { calls++; provider.apply(context.actionID, "performed");
      return { payload: { kind: "failed", error: { code: "EXPECTED", message: "original", details: null } }, evidence: { receipt: "one" }, measurements: [] }; } }, { create() { return {}; } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
      actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
    return node;
  };
  const firstNode = setup(firstWorker); await firstNode.start();
  await client.client.submit({ requestKey: "spool-close", agent: agentRef, input: null, config: null });
  await eventually(() => requests.length > 0, "persisted report before failed transport");
  const original = requests[0]!, close = await firstWorker.close({ timeoutMs: 150 });
  assert.equal(close.stopped, false); assert.deepEqual(close.remainingActionIDs, [original.actionID]);
  await eventually(() => { try { const probe = new ReportSpool(spoolDirectory, 1_000_000, firstWorker.binding, "node-a");
    const present = probe.next(); probe.close(); return present !== null; } catch { return false; } }, "closed session releases durable spool lock", 5000);
  rejectReports = false;
  secondWorker = await connectHarness({ endpoint, tokenProvider: () => "worker-token" });
  const nextNode = setup(secondWorker); await nextNode.start();
  const row = await eventually(() => observer.query("SELECT id,attempt_id,report_json,authority_json FROM action_reports WHERE action_id=?", [original.actionID])[0] ?? false, "same-process recovered report", 5000);
  assert.equal(row.attempt_id, original.attemptID); assert.equal(row.authority_json, null); assert.deepEqual(JSON.parse(row.report_json as string), original.report);
  const recovered = requests.find(item => item.observationOnly === true); assert(recovered); assert.equal(recovered.incarnation, original.incarnation);
  assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1);
});
