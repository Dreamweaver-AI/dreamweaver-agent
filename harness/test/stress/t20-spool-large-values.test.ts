import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { test } from "node:test";
import { AsyncReportSpool } from "../../src/capacity/report-spool-async.js";
import type { SpoolSource } from "../../src/capacity/report-spool.js";

const binding = { domainID: "domain", principalID: "worker" };
const source: SpoolSource = { nodeID: "node", incarnation: "incarnation", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
  grant: { kind: "action", subjectID: "action", nodeID: "node", incarnation: "incarnation", workerPrincipalID: "worker", epoch: 1, expiresAt: 100, attemptID: "attempt", attemptNumber: 1 } };

for (const sample of [{ variant: "single-string", mib: 16 }, { variant: "many-fields", mib: 16 }, { variant: "single-string", mib: 64 }] as const) {
  const { variant, mib } = sample;
  test(`durable spool handles a ${mib} MiB ${variant} sample`, { timeout: 120_000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "harness-large-spool-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable();
    const value = variant === "single-string" ? "x".repeat(mib * 1024 * 1024)
      : Object.fromEntries(Array.from({ length: mib * 256 }, (_, i) => [`field-${i}`, "x".repeat(4096)]));
    const quota = (mib + 8) * 1024 * 1024;
    const spool = new AsyncReportSpool(directory, quota, binding, "node");
    await spool.validate(binding, "node");
    const key = await spool.reserve(source, (mib + 4) * 1024 * 1024), started = performance.now();
    await spool.save(key, source, { kind: "report", value: { payload: { kind: "succeeded", value }, evidence: null, measurements: [] } });
    const saveMs = performance.now() - started;
    await spool.close();
    const reopened = new AsyncReportSpool(directory, quota, binding, "node");
    await reopened.validate(binding, "node");
    const head = await reopened.head(); assert(head && "chunked" in head); assert.equal(head.key, key); assert.deepEqual(head.source, source);
    const chunks = await reopened.chunks(key), hash = createHash("sha256");
    assert.ok(chunks.length > mib * 1024 * 1024);
    for (let offset = 0; offset < chunks.length;) { const chunk = await chunks.read(offset); assert.ok(chunk.byteLength <= 65_536); hash.update(chunk); offset += chunk.byteLength; }
    assert.equal(hash.digest("hex"), chunks.digest);
    await reopened.remove(key); await reopened.close(); lag.disable();
    t.diagnostic(JSON.stringify({ variant, mib, reportBytes: chunks.length, saveMs, eventLoopMaxMs: lag.max / 1e6, eventLoopP99Ms: lag.percentile(99) / 1e6 }));
  });
}
