import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHarnessNode } from "../src/capacity/index.js";
import { AsyncReportSpool } from "../src/capacity/report-spool-async.js";
import type { SpoolSource } from "../src/capacity/report-spool.js";
import { harnessError, type ActionAssignment, type NodeCall, type NodeRPCMap } from "../src/contract/index.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve }; }

for (const chunked of [false, true]) test(`Node chooses ${chunked ? "durable staged" : "inline legacy"} report delivery`, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-node-staged-"));
  const finished = deferred<void>(); let claimed = false, stagedCalls = 0, legacyCalls = 0;
  const text = "界".repeat(chunked ? 30_000 : 100);
  const call = (async (method, raw) => {
    const params = raw as { nodeID: string; incarnation: string; grant?: ActionAssignment["lease"] };
    if (method === "register" || method === "renew") return { nodeID: params.nodeID, incarnation: params.incarnation, expiresAt: Date.now() + 100_000, serverTime: Date.now(), heartbeatMs: 10_000, pollMs: 1 };
    if (method === "claim") {
      if (claimed) return { assignment: null }; claimed = true;
      const lease = { kind: "action" as const, subjectID: "action", nodeID: params.nodeID, incarnation: params.incarnation, workerPrincipalID: "worker", epoch: 1,
        expiresAt: Date.now() + 60_000, attemptID: "attempt", attemptNumber: 1 };
      const assignment: ActionAssignment = { action: true, runID: "run", rootID: "run", actionID: "action", principalID: "alice",
        request: { key: "key", kind: "capacity", target: { id: "capacity", version: "1" }, input: null, config: null, policies: [] },
        checkpoint: { revision: 0, value: null }, mode: "automatic-recovery", recovering: false, stage: "execute", attemptID: "attempt", attemptNumber: 1,
        assignmentID: "attempt", nodeID: params.nodeID, incarnation: params.incarnation, lease, leaseTTLms: 60_000, reportValueLimit: 200_000 };
      return { assignment };
    }
    if (method === "verifyLease") return { valid: true };
    if (method === "dispatchAction") return { dispatched: true };
    if (method === "reportAction") {
      legacyCalls++; const report = (raw as NodeRPCMap["reportAction"]["params"]).report;
      assert.equal(report.kind, "report"); finished.resolve(); return { stored: true };
    }
    if (method === "quiesce") return { quiesced: true };
    if (method === "unregister") return { stopped: true };
    if (method === "releaseLease") return { released: true };
    throw new Error(`unexpected ${method}`);
  }) as NodeCall;
  const node = createHarnessNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, reportSpool: { directory, maxBytes: 500_000 } },
    { binding: { domainID: "domain", principalID: "worker" }, maxValueBytes: 200_000, call,
      async sendStagedReport(source, chunks, current) {
        stagedCalls++; assert.equal(source.attemptID, "attempt"); assert.equal(source.phase, "execute"); assert.equal(current().observationOnly, false);
        const hash = createHash("sha256"); let offset = 0;
        while (offset < chunks.length) { const bytes = await chunks.read(offset); hash.update(bytes); offset += bytes.length; }
        assert.equal(hash.digest("hex"), chunks.digest);
        if (stagedCalls === 1) throw harnessError("TRANSPORT_UNCERTAIN", "Injected lost acknowledgement");
        finished.resolve(); return { stored: true };
      } });
  node.registerCapacity({ ref: { id: "capacity", version: "1" }, validateInput() {}, validateOutput() {}, async execute() {
    return { payload: { kind: "succeeded", value: text }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  t.after(async () => { await node.stop({ mode: "interrupt", timeoutMs: 1000 }); rmSync(directory, { recursive: true, force: true }); });
  await node.start(); await finished.promise;
  const stopped = await node.stop({ mode: "drain", timeoutMs: 5000 }); assert.equal(stopped.stopped, true);
  assert.equal(stagedCalls, chunked ? 2 : 0); assert.equal(legacyCalls, chunked ? 0 : 1);
});

test("Node restart sends retained chunked report under its original source as observation only", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-node-staged-recover-")), binding = { domainID: "domain", principalID: "worker" };
  const old: SpoolSource = { nodeID: "node-a", incarnation: "old-incarnation", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
    grant: { kind: "action", subjectID: "action", nodeID: "node-a", incarnation: "old-incarnation", workerPrincipalID: "worker", epoch: 1, expiresAt: 1000, attemptID: "attempt", attemptNumber: 1 } };
  const spool = new AsyncReportSpool(directory, 500_000, binding, "node-a");
  await spool.validate(binding, "node-a"); const key = await spool.reserve(old, 200_000);
  await spool.save(key, old, { kind: "report", value: { payload: { kind: "succeeded", value: "界".repeat(30_000) }, evidence: null, measurements: [] } });
  await spool.close();
  const delivered = deferred<void>(); let legacyCalls = 0, stagedCalls = 0;
  const call = (async (method, raw) => {
    const params = raw as { nodeID: string; incarnation: string };
    if (method === "register") return { ...params, expiresAt: Date.now() + 100_000, serverTime: Date.now(), heartbeatMs: 10_000, pollMs: 1 };
    if (method === "claim") return { assignment: null };
    if (method === "reportAction") { legacyCalls++; throw new Error("must not materialize staged report"); }
    if (method === "quiesce") return { quiesced: true };
    if (method === "unregister") return { stopped: true };
    throw new Error(`unexpected ${method}`);
  }) as NodeCall;
  t.mock.method(AsyncReportSpool.prototype, "next", async () => { throw new Error("must not assemble retained report"); });
  const node = createHarnessNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, reportSpool: { directory, maxBytes: 500_000 } },
    { binding, maxValueBytes: 200_000, call, async sendStagedReport(source, chunks, current) {
      stagedCalls++; assert.equal(source.incarnation, old.incarnation); assert.equal(source.attemptID, old.attemptID);
      assert.equal(current().observationOnly, true); assert.equal(current().grant.epoch, old.grant.epoch);
      assert.equal((await chunks.read(0)).length, 65_536); delivered.resolve(); return { stored: true };
    } });
  node.registerCapacity({ ref: { id: "capacity", version: "1" }, validateInput() {}, validateOutput() {}, async execute() { throw new Error("must not execute"); } }, { create() { return {}; } });
  t.after(async () => { await node.stop({ mode: "interrupt", timeoutMs: 1000 }); rmSync(directory, { recursive: true, force: true }); });
  await node.start(); await delivered.promise;
  assert.equal((await node.stop({ mode: "drain", timeoutMs: 5000 })).stopped, true);
  assert.equal(stagedCalls, 1); assert.equal(legacyCalls, 0);
});
