import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AsyncReportSpool } from "../../src/capacity/report-spool-async.js";
import type { SpoolSource } from "../../src/capacity/report-spool.js";
import { canonicalJson } from "../../src/contract/index.js";

// Standalone stress test, intentionally excluded from the default test glob.
test("16 MiB source stays bounded on disk and recovers its original identity", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-16m-source-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binding = { domainID: "domain", principalID: "worker" }, largeRunID = `run-${"x".repeat(16 * 1024 * 1024)}`;
  const source: SpoolSource = { nodeID: "node", incarnation: "incarnation", runID: largeRunID, actionID: "action", attemptID: "attempt",
    assignmentID: "attempt", phase: "execute", grant: { kind: "action", subjectID: "action", nodeID: "node", incarnation: "incarnation",
      workerPrincipalID: "worker", epoch: 1, expiresAt: 100, attemptID: "attempt", attemptNumber: 1 } };
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] } };
  // This independently computed test oracle is deliberately outside the spool
  // implementation and is small enough to fit this test runtime's string limit.
  const expectedDigest = createHash("sha256").update(canonicalJson(source), "utf8").digest("hex");
  const spool = new AsyncReportSpool(directory, 20 * 1024 * 1024, binding, "node");
  await spool.validate(binding, "node"); const key = await spool.reserve(source, 100_000);
  await spool.save(key, source, report); await spool.close();
  const raw = new DatabaseSync(join(directory, "report-spool.sqlite"));
  const row = raw.prepare("SELECT source,source_format,source_bytes,source_digest FROM reports WHERE key=?").get(key)!;
  const stats = raw.prepare("SELECT count(*) n,max(length(bytes)) largest,sum(length(bytes)) total FROM report_source_chunks WHERE report_key=?").get(key)!;
  assert.match(key, /^v2:[a-f0-9]{64}$/); assert.equal(row.source, "null"); assert.equal(row.source_format, "chunks-v1");
  assert.equal(row.source_digest, expectedDigest); assert.equal(row.source_bytes, stats.total);
  assert.ok(Number(stats.n) >= 256); assert.ok(Number(stats.largest) <= 65_536); raw.close();
  const reopened = new AsyncReportSpool(directory, 20 * 1024 * 1024, binding, "node");
  await reopened.validate(binding, "node");
  const retained = await reopened.next(); assert(retained);
  assert.equal(retained.key, key); assert.equal(retained.source.runID, largeRunID);
  assert.deepEqual({ ...retained.source, runID: "run" }, { ...source, runID: "run" }); assert.deepEqual(retained.report, report);
  await reopened.remove(key); await reopened.close();
  t.diagnostic(JSON.stringify({ sourceRunBytes: Buffer.byteLength(largeRunID), sourceBytes: row.source_bytes, chunks: stats.n, sourceDigest: expectedDigest, key }));
});
