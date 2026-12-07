import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { test } from "node:test";
import { canonicalJsonChunks } from "../../src/contract/index.js";
import { inspectVerifiedReport, verifyReportValue } from "../../src/persistence/report-verifier.js";
import { SQLiteStore, ValueStore } from "../../src/persistence/index.js";

for (const variant of ["single-string", "many-fields"] as const) {
  test(`worker verifies a 16 MiB ${variant} without returning its native report`, { timeout: 120_000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "harness-large-verifier-"));
    const store = new SQLiteStore(join(directory, "db.sqlite"));
    t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
    const value = variant === "single-string" ? "x".repeat(16 * 1024 * 1024)
      : Object.fromEntries(Array.from({ length: 4096 }, (_, i) => [`field-${i}`, "x".repeat(4096)]));
    const report = { kind: "report", value: { payload: { kind: "succeeded", value }, evidence: null, measurements: [] } };
    const chunks = canonicalJsonChunks(report), hash = createHash("sha256"); let length = 0;
    for (const chunk of chunks) { length += chunk.length; hash.update(chunk); }
    const ref = { id: "report", owner: "owner", encoding: "utf8-v1", length, digest: hash.digest("hex") }, values = new ValueStore(store, length + 1);
    values.begin(ref); let offset = 0;
    for (const chunk of chunks) { values.append(ref.id, ref.owner, offset, chunk); offset += chunk.length; }
    await values.seal(ref.id, ref.owner);
    const lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable(); const started = performance.now();
    const proof = await verifyReportValue(store, ref), sizes = inspectVerifiedReport(store, ref, proof);
    lag.disable(); assert.ok(sizes.valueBytes > 16 * 1024 * 1024); assert.equal(sizes.evidenceBytes, 4);
    t.diagnostic(JSON.stringify({ variant, reportBytes: length, durationMs: performance.now() - started,
      eventLoopMaxMs: lag.max / 1e6, eventLoopP99Ms: lag.percentile(99) / 1e6 }));
  });
}
