import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { AsyncReportSpool } from "../src/capacity/report-spool-async.js";
import { ReportSpool, type SpoolSource } from "../src/capacity/report-spool.js";
import { canonicalJson } from "../src/contract/index.js";

const binding = { domainID: "domain", principalID: "worker" };
const source: SpoolSource = { nodeID: "node", incarnation: "incarnation", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
  grant: { kind: "action", subjectID: "action", nodeID: "node", incarnation: "incarnation", workerPrincipalID: "worker", epoch: 1, expiresAt: 100, attemptID: "attempt", attemptNumber: 1 } };

test("worker measures canonical report bytes and hashes oversized values", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-measure-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spool = new AsyncReportSpool(directory, 2_000_000, binding, "node");
  await spool.validate(binding, "node");
  const value = { text: "界😀\\\"".repeat(30_000), nested: [1, true, null] };
  const encoded = canonicalJson(value), size = Buffer.byteLength(encoded);
  assert.deepEqual(await spool.measure(value, size), { oversized: false });
  assert.deepEqual(await spool.measure(value, size - 1), { oversized: true, digest: createHash("sha256").update(encoded).digest("hex") });
  await spool.close();
});

test("large retained reports use bounded durable chunks and survive reopening", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-chunk-spool-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const value = { payload: { kind: "succeeded" as const, value: "界😀".repeat(45_000) }, evidence: { id: "receipt" }, measurements: [] };
  const report = { kind: "report" as const, value };
  const spool = new AsyncReportSpool(directory, 2_000_000, binding, "node");
  await spool.validate(binding, "node");
  const key = await spool.reserve(source, 1_000_000);
  await spool.save(key, source, report);
  await spool.save(key, source, report); // Retry after a lost acknowledgement.
  await spool.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  const metadata = raw.prepare("SELECT report,format,state FROM reports WHERE key=?").get(key)!;
  const stats = raw.prepare("SELECT count(*) n,max(length(bytes)) max_size,sum(length(bytes)) total FROM report_chunks WHERE report_key=?").get(key)!;
  assert.equal(metadata.report, null); assert.equal(metadata.format, "chunks-v1"); assert.equal(metadata.state, "ready");
  assert.ok(Number(stats.n) > 1); assert.ok(Number(stats.max_size) <= 65_536); assert.ok(Number(stats.total) > 65_536);
  raw.close();
  const reopened = new AsyncReportSpool(directory, 2_000_000, binding, "node");
  await reopened.validate(binding, "node");
  const head = await reopened.head();
  assert.ok(head && "chunked" in head);
  assert.equal(head.key, key);
  assert.deepEqual(head.source, source);
  const chunks = await reopened.chunks(key);
  const hash = createHash("sha256"); let offset = 0;
  while (offset < chunks.length) {
    const bytes = await chunks.read(offset);
    assert.ok(bytes.byteLength > 0 && bytes.byteLength <= 65_536);
    hash.update(bytes); offset += bytes.byteLength;
  }
  assert.equal(hash.digest("hex"), chunks.digest);
  assert.equal(offset, Number(stats.total));
  assert.deepEqual(await reopened.next(), { key, source, report });
  await reopened.remove(key); assert.equal(await reopened.next(), null); await reopened.close();
});

test("partial spool content is not exposed as a recoverable report", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-partial-spool-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spool = new ReportSpool(directory, 100_000, binding, "node"), key = spool.reserve(source, 90_000);
  spool.appendChunk(key, 0, Buffer.from('{"kind":"report",'));
  spool.close();
  const reopened = new ReportSpool(directory, 100_000, binding, "node");
  await reopened.validate(binding, "node"); assert.equal(reopened.next(), null); reopened.close();
});

test("tampering with a completed spool chunk prevents recovery", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-tampered-spool-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spool = new AsyncReportSpool(directory, 200_000, binding, "node");
  await spool.validate(binding, "node"); const key = await spool.reserve(source, 150_000);
  await spool.save(key, source, { kind: "report", value: { payload: "a".repeat(90_000), evidence: null, measurements: [] } });
  await spool.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  raw.prepare("UPDATE report_chunks SET bytes=? WHERE report_key=? AND offset_bytes=0").run(Buffer.from("tampered"), key); raw.close();
  const reopened = new AsyncReportSpool(directory, 200_000, binding, "node");
  await assert.rejects(reopened.validate(binding, "node")); await reopened.close();
});

test("losing the completed chunked-spool acknowledgement retains exactly the original report", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-chunk-spool-unknown-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const report = { kind: "report" as const, value: { payload: "x".repeat(90_000), evidence: null, measurements: [] } };
  const spool = new AsyncReportSpool(directory, 200_000, binding, "node");
  await spool.validate(binding, "node"); const key = await spool.reserve(source, 150_000);
  const post = Worker.prototype.postMessage, emit = Worker.prototype.emit;
  let finalID: number | undefined;
  t.mock.method(Worker.prototype, "postMessage", function(this: Worker, value: unknown, ...rest: Parameters<Worker["postMessage"]> extends [unknown, ...infer R] ? R : never) {
    if (value && typeof value === "object" && "method" in value && value.method === "finishChunks" && "id" in value && typeof value.id === "number") finalID = value.id;
    return post.call(this, value, ...rest);
  });
  t.mock.method(Worker.prototype, "emit", function(this: Worker, event: string | symbol, ...args: unknown[]) {
    if (event === "message" && finalID !== undefined && args[0] && typeof args[0] === "object" && "id" in args[0] && args[0].id === finalID) {
      void this.terminate(); return true;
    }
    return emit.call(this, event, ...args);
  });
  await assert.rejects(spool.save(key, source, report)); await assert.rejects(spool.close());
  const reopened = new ReportSpool(directory, 200_000, binding, "node");
  await reopened.validate(binding, "node"); assert.deepEqual(reopened.next(), { key, source, report }); reopened.close();
});
