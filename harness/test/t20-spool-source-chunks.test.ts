import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { AsyncReportSpool } from "../src/capacity/report-spool-async.js";
import { ReportSpool, type SpoolSource } from "../src/capacity/report-spool.js";
import { createHarnessNode } from "../src/capacity/index.js";
import type { NodeCall } from "../src/contract/index.js";
import { canonicalJson } from "../src/contract/index.js";

const binding = { domainID: "domain", principalID: "worker" };
function longSource(): SpoolSource {
  const actionID = `action-${"界".repeat(30_000)}`, attemptID = `attempt-${"z".repeat(75_000)}`;
  return { nodeID: "node", incarnation: "incarnation", runID: "run", actionID, attemptID, assignmentID: attemptID, phase: "execute",
    grant: { kind: "action", subjectID: actionID, nodeID: "node", incarnation: "incarnation", workerPrincipalID: "worker", epoch: 1,
      expiresAt: 100, attemptID, attemptNumber: 1 } };
}

function assertBoundedWorkerValue(value: unknown, seen = new Set<object>()): void {
  if (typeof value === "string") { assert.ok(Buffer.byteLength(value, "utf8") <= 65_536, "worker message contains a whole long identity"); return; }
  if (!value || typeof value !== "object" || ArrayBuffer.isView(value) || value instanceof ArrayBuffer || seen.has(value)) return;
  seen.add(value);
  for (const entry of Object.values(value)) assertBoundedWorkerValue(entry, seen);
}

test("long source is bounded on disk and renewed source retains its exact identity across reopen", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-source-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const initial = longSource(), renewed = { ...initial, grant: { ...initial.grant, expiresAt: Number.MAX_SAFE_INTEGER } };
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] } };
  const spool = new AsyncReportSpool(directory, 2_000_000, binding, "node"); await spool.validate(binding, "node");
  const key = await spool.reserve(initial, 500_000);
  assert.match(key, /^v2:[a-f0-9]{64}$/);
  const altered = { ...renewed, actionID: `${renewed.actionID}x`, grant: { ...renewed.grant, subjectID: `${renewed.actionID}x` } };
  await assert.rejects(spool.save(key, altered, report), { name: "HarnessError" });
  await spool.save(key, renewed, report); await spool.save(key, renewed, report);
  assert.deepEqual(await spool.actionIDs(), [initial.actionID]);
  await spool.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  const row = raw.prepare("SELECT key,source,source_format,source_ready,source_expires_at,report,format FROM reports WHERE key=?").get(key)!;
  const stats = raw.prepare("SELECT COUNT(*) n,max(length(bytes)) largest,sum(length(bytes)) total FROM report_source_chunks WHERE report_key=?").get(key)!;
  assert.equal(row.source, "null"); assert.equal(row.source_format, "chunks-v1"); assert.equal(row.source_ready, 1);
  assert.equal(row.source_expires_at, Number.MAX_SAFE_INTEGER); assert.equal(row.report, null); assert.equal(row.format, "chunks-v1");
  assert.ok(Number(stats.n) > 1); assert.ok(Number(stats.largest) <= 65_536); assert.ok(Number(stats.total) > 65_536); raw.close();
  const reopened = new AsyncReportSpool(directory, 2_000_000, binding, "node");
  await reopened.validate(binding, "node"); assert.deepEqual(await reopened.next(), { key, source: renewed, report });
  await reopened.remove(key); assert.equal(await reopened.next(), null); await reopened.close();
});

test("a changed durable source chunk cannot be recovered as an original identity", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-source-tamper-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = longSource(), spool = new AsyncReportSpool(directory, 2_000_000, binding, "node");
  await spool.validate(binding, "node"); const key = await spool.reserve(source, 500_000);
  await spool.save(key, source, { kind: "report", value: { payload: "ok", evidence: null, measurements: [] } }); await spool.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  raw.prepare("UPDATE report_source_chunks SET bytes=? WHERE report_key=? AND offset_bytes=0").run(Buffer.from("tamper"), key); raw.close();
  const reopened = new AsyncReportSpool(directory, 2_000_000, binding, "node");
  await assert.rejects(reopened.validate(binding, "node")); await reopened.close();
});

test("long node and session identities use bounded chunks and compare exact bytes on reopen", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-identity-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const longBinding = { domainID: `domain-${"界".repeat(28_000)}`, principalID: `worker-${"x".repeat(70_000)}` };
  const nodeID = `node-${"n".repeat(70_000)}`, old = longSource();
  const source: SpoolSource = { ...old, nodeID, grant: { ...old.grant, nodeID, workerPrincipalID: longBinding.principalID } };
  const post = Worker.prototype.postMessage, emit = Worker.prototype.emit; let sourceTransfers = 0, identityTransfers = 0;
  t.mock.method(Worker.prototype, "postMessage", function(this: Worker, message: unknown, ...rest: Parameters<Worker["postMessage"]> extends [unknown, ...infer R] ? R : never) {
    assertBoundedWorkerValue(message);
    if (message && typeof message === "object" && "method" in message && message.method === "openIdentityChunk") identityTransfers++;
    return post.call(this, message, ...rest);
  });
  t.mock.method(Worker.prototype, "emit", function(this: Worker, event: string | symbol, ...args: unknown[]) {
    if (event === "message") {
      assertBoundedWorkerValue(args[0]);
      if (args[0] && typeof args[0] === "object" && "result" in args[0] && args[0].result instanceof Uint8Array) sourceTransfers++;
    }
    return emit.call(this, event, ...args);
  });
  const spool = new AsyncReportSpool(directory, 3_000_000, longBinding, nodeID); await spool.validate(longBinding, nodeID);
  const key = await spool.reserve(source, 500_000);
  await spool.save(key, source, { kind: "report", value: { payload: "ok", evidence: null, measurements: [] } }); await spool.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  const identity = raw.prepare("SELECT * FROM identity").get()!, sizes = raw.prepare("SELECT count(*) n,max(length(bytes)) largest FROM identity_chunks").get()!;
  assert.equal(identity.encoding, "chunks-v1"); assert.equal(identity.domain_id, ""); assert.equal(identity.principal_id, ""); assert.equal(identity.node_id, "");
  assert.ok(Number(sizes.n) > 3); assert.ok(Number(sizes.largest) <= 65_536); raw.close();
  const wrong = new AsyncReportSpool(directory, 3_000_000, { ...longBinding, domainID: `${longBinding.domainID}x` }, nodeID);
  await assert.rejects(wrong.validate({ ...longBinding, domainID: `${longBinding.domainID}x` }, nodeID), { name: "HarnessError" });
  await assert.rejects(wrong.close());
  const reopened = new AsyncReportSpool(directory, 3_000_000, longBinding, nodeID);
  await reopened.validate(longBinding, nodeID); assert.equal((await reopened.next())?.source.actionID, source.actionID); await reopened.close();
  assert.ok(identityTransfers > 1); assert.ok(sourceTransfers > 1);
  const damaged = new DatabaseSync(join(directory, "report-spool.sqlite"));
  damaged.prepare("UPDATE identity_chunks SET bytes=? WHERE field='node_id' AND offset_bytes=0").run(Buffer.from("tampered")); damaged.close();
  const rejected = new AsyncReportSpool(directory, 3_000_000, longBinding, nodeID);
  await assert.rejects(rejected.validate(longBinding, nodeID), { name: "HarnessError" }); await assert.rejects(rejected.close());
  const preserved = new DatabaseSync(join(directory, "report-spool.sqlite"));
  assert.equal(preserved.prepare("SELECT count(*) n FROM reports WHERE key=? AND state='ready'").get(key)!.n, 1); preserved.close();
});

test("interrupted long identity staging resumes only matching content", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-identity-partial-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const nodeID = `node-${"n".repeat(150_000)}`, spool = new ReportSpool(directory, 500_000, binding, nodeID); spool.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  const digest = (value: string) => createHash("sha256").update(canonicalJson(value)).digest("hex");
  raw.prepare("UPDATE identity SET encoding='staging-v1',domain_id=?,principal_id=?,node_id=?")
    .run(digest(binding.domainID), digest(binding.principalID), digest(nodeID));
  raw.exec("DELETE FROM identity_chunks WHERE field='node_id' AND offset_bytes>=65536"); raw.close();
  assert.throws(() => new ReportSpool(directory, 500_000, binding, `other-${nodeID}`), { name: "HarnessError" });
  const resumed = new ReportSpool(directory, 500_000, binding, nodeID); await resumed.validate(binding, nodeID); resumed.close();
  const verify = new DatabaseSync(join(directory, "report-spool.sqlite"));
  assert.equal(verify.prepare("SELECT encoding FROM identity").get()!.encoding, "chunks-v1");
  assert.ok(Number(verify.prepare("SELECT count(*) n FROM identity_chunks WHERE field='node_id'").get()!.n) >= 3); verify.close();
});

test("process termination after a durable identity chunk resumes its staged identity", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-identity-crash-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL("./fixtures/spool-identity-crash.ts", import.meta.url));
  const child = spawnSync(process.execPath, ["--import", "tsx", fixture, directory], { encoding: "utf8" });
  assert.equal(child.status, 73, child.stderr);
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  assert.equal(raw.prepare("SELECT encoding FROM identity").get()!.encoding, "staging-v1");
  assert.equal(raw.prepare("SELECT count(*) n FROM identity_chunks").get()!.n, 1); raw.close();
  const nodeID = `node-${"n".repeat(150_000)}`;
  assert.throws(() => new ReportSpool(directory, 500_000, { ...binding, domainID: "wrong" }, nodeID), { name: "HarnessError" });
  assert.throws(() => new ReportSpool(directory, 500_000, binding, `${nodeID}x`), { name: "HarnessError" });
  const stillStaged = new DatabaseSync(join(directory, "report-spool.sqlite"));
  assert.equal(stillStaged.prepare("SELECT count(*) n FROM identity_chunks").get()!.n, 1); stillStaged.close();
  const resumed = new ReportSpool(directory, 500_000, binding, nodeID); await resumed.validate(binding, nodeID); resumed.close();
  const verify = new DatabaseSync(join(directory, "report-spool.sqlite"));
  assert.equal(verify.prepare("SELECT encoding FROM identity").get()!.encoding, "chunks-v1"); verify.close();
});

test("long identity spool keeps exclusive ownership between chunk commits", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-identity-exclusive-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const nodeID = `node-${"n".repeat(150_000)}`, first = new ReportSpool(directory, 500_000, binding, nodeID);
  const second = new AsyncReportSpool(directory, 500_000, binding, nodeID);
  await assert.rejects(second.validate(binding, nodeID)); await assert.rejects(second.close()); first.close();
  const successor = new ReportSpool(directory, 500_000, binding, nodeID);
  await successor.validate(binding, nodeID); successor.close();
});

test("legacy and chunked source forms cannot reserve the same attempt twice", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-source-key-conflict-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const short: SpoolSource = { nodeID: "node", incarnation: "incarnation", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
    grant: { kind: "action", subjectID: "action", nodeID: "node", incarnation: "incarnation", workerPrincipalID: "worker", epoch: 1, expiresAt: 100, attemptID: "attempt", attemptNumber: 1 } };
  const long = { ...short, runID: `run-${"r".repeat(70_000)}` };
  const spool = new AsyncReportSpool(directory, 1_000_000, binding, "node"); await spool.validate(binding, "node");
  const oldKey = await spool.reserve(short, 100_000);
  await assert.rejects(spool.reserve(long, 100_000), { name: "HarnessError" });
  await spool.remove(oldKey);
  const newKey = await spool.reserve(long, 100_000);
  await assert.rejects(spool.reserve(short, 100_000), { name: "HarnessError" });
  await spool.remove(newKey); await spool.close();
});

test("long Unicode legacy key conflicts with the short chunked identity", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-source-legacy-key-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = longSource(), attemptID = `attempt-${"😀".repeat(30_000)}`;
  source.attemptID = attemptID; source.assignmentID = attemptID; source.grant.attemptID = attemptID;
  // Use the legacy writer to model a record persisted before source chunking.
  const legacy = new ReportSpool(directory, 2_000_000, binding, "node");
  const key = legacy.reserve(source, 100_000);
  legacy.save(key, source, { kind: "report", value: { payload: "ok", evidence: null, measurements: [] } }); legacy.close();
  const spool = new AsyncReportSpool(directory, 2_000_000, binding, "node"); await spool.validate(binding, "node");
  await assert.rejects(spool.reserve(source, 100_000), { name: "HarnessError" });
  assert.equal((await spool.next())?.source.attemptID, attemptID); await spool.close();
});

test("interrupted source staging is not a recoverable or executable reservation", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-source-partial-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spool = new ReportSpool(directory, 2_000_000, binding, "node"), key = `v2:${"a".repeat(64)}`;
  spool.beginChunkedSource(key, 90_000, "b".repeat(64), 100_000);
  spool.appendSourceChunk(key, 0, Buffer.from('{"nodeID":')); spool.close();
  const reopened = new ReportSpool(directory, 2_000_000, binding, "node");
  await reopened.validate(binding, "node"); assert.equal(reopened.next(), null);
  reopened.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  assert.equal(raw.prepare("SELECT count(*) n FROM reports").get()!.n, 0);
  assert.equal(raw.prepare("SELECT count(*) n FROM report_source_chunks").get()!.n, 0); raw.close();
});

test("lost chunked report acknowledgement preserves the full original long source", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-source-unknown-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = longSource(), report = { kind: "report" as const, value: { payload: "ok", evidence: null, measurements: [] } };
  const spool = new AsyncReportSpool(directory, 2_000_000, binding, "node");
  await spool.validate(binding, "node"); const key = await spool.reserve(source, 500_000);
  const post = Worker.prototype.postMessage, emit = Worker.prototype.emit; let finishID: number | undefined;
  t.mock.method(Worker.prototype, "postMessage", function(this: Worker, value: unknown, ...rest: Parameters<Worker["postMessage"]> extends [unknown, ...infer R] ? R : never) {
    if (value && typeof value === "object" && "method" in value && value.method === "finishChunks" && "id" in value && typeof value.id === "number") finishID = value.id;
    return post.call(this, value, ...rest);
  });
  t.mock.method(Worker.prototype, "emit", function(this: Worker, event: string | symbol, ...args: unknown[]) {
    if (event === "message" && finishID !== undefined && args[0] && typeof args[0] === "object" && "id" in args[0] && args[0].id === finishID) {
      void this.terminate(); return true;
    }
    return emit.call(this, event, ...args);
  });
  await assert.rejects(spool.save(key, source, report)); await assert.rejects(spool.close());
  const reopened = new ReportSpool(directory, 2_000_000, binding, "node");
  await reopened.validate(binding, "node"); assert.deepEqual(reopened.next(), { key, source, report }); reopened.close();
});

test("node restart recovers a long source by its original identity without re-execution", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-long-source-node-")), nodeID = `node-${"n".repeat(70_000)}`;
  const old = longSource(), source: SpoolSource = { ...old, nodeID, grant: { ...old.grant, nodeID } };
  const spool = new AsyncReportSpool(directory, 2_000_000, binding, nodeID); await spool.validate(binding, nodeID);
  const key = await spool.reserve(source, 500_000);
  await spool.save(key, source, { kind: "report", value: { payload: "ok", evidence: null, measurements: [] } }); await spool.close();
  let complete!: () => void, staged = 0, calls = 0;
  const delivered = new Promise<void>(resolve => { complete = resolve; });
  const call = (async (method, raw) => {
    const params = raw as { nodeID: string; incarnation: string };
    if (method === "register") return { ...params, expiresAt: Date.now() + 100_000, serverTime: Date.now(), heartbeatMs: 10_000, pollMs: 1 };
    if (method === "claim") return { assignment: null };
    if (method === "quiesce") return { quiesced: true };
    if (method === "unregister") return { stopped: true };
    throw new Error(`unexpected ${method}`);
  }) as NodeCall;
  t.mock.method(AsyncReportSpool.prototype, "next", async () => { throw new Error("must not assemble retained report"); });
  const node = createHarnessNode({ nodeID, concurrency: { runs: 1, actions: 1 }, reportSpool: { directory, maxBytes: 2_000_000 } },
    { binding, maxValueBytes: 500_000, call, async sendStagedReport(actual, chunks, current) {
      staged++; assert.equal(actual.actionID, source.actionID); assert.equal(actual.attemptID, source.attemptID);
      assert.equal(actual.nodeID, source.nodeID); assert.equal(actual.incarnation, source.incarnation);
      assert.equal(actual.grant.epoch, source.grant.epoch); assert.equal(current().observationOnly, true);
      assert.ok((await chunks.read(0)).length > 0); complete(); return { stored: true };
    } });
  node.registerCapacity({ ref: { id: "capacity", version: "1" }, validateInput() {}, validateOutput() {}, async execute() { calls++; throw new Error("must not execute"); } }, { create() { return {}; } });
  t.after(async () => { await node.stop({ mode: "interrupt", timeoutMs: 1000 }); rmSync(directory, { recursive: true, force: true }); });
  await node.start(); await delivered;
  assert.equal((await node.stop({ mode: "drain", timeoutMs: 5000 })).stopped, true);
  assert.equal(staged, 1); assert.equal(calls, 0);
});
