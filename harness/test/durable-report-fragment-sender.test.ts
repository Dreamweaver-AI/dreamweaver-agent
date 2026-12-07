import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AsyncReportSpool } from "../src/capacity/report-spool-async.js";
import type { SpoolSource } from "../src/capacity/report-spool.js";
import { DurableReportFragmentSender } from "../src/message/durable-report-fragment-sender.js";

test("durable report sender reads bounded spool chunks and preserves identity across a spool restart", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-durable-sender-")), binding = { domainID: "domain", principalID: "worker" };
  const source: SpoolSource = { nodeID: "node-a", incarnation: "incarnation", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
    grant: { kind: "action", subjectID: "action", nodeID: "node-a", incarnation: "incarnation", workerPrincipalID: "worker", epoch: 1, expiresAt: 1000, attemptID: "attempt", attemptNumber: 1 } };
  let spool = new AsyncReportSpool(directory, 500_000, binding, "node-a");
  t.after(async () => { await spool.close(); rmSync(directory, { recursive: true, force: true }); });
  await spool.validate(binding, "node-a"); const key = await spool.reserve(source, 250_000);
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "界😀".repeat(20_000) }, evidence: null, measurements: [] } };
  await spool.save(key, source, report);
  const firstSender = new DurableReportFragmentSender(await spool.chunks(key), "stable-transfer"), first = await firstSender.fragment(0);
  assert.equal(first.bytes.length, 65_536); assert.deepEqual(await firstSender.fragment(0), first);
  await spool.close(); spool = new AsyncReportSpool(directory, 500_000, binding, "node-a"); await spool.validate(binding, "node-a");
  const resumed = new DurableReportFragmentSender(await spool.chunks(key), "stable-transfer");
  assert.equal(resumed.total, firstSender.total); assert.equal(resumed.digest, firstSender.digest);
  assert.deepEqual(await resumed.fragment(0), first);
  assert((await resumed.fragment(65_536)).bytes.length > 0);
  await spool.remove(key);
  await assert.rejects(resumed.fragment(0));
});
