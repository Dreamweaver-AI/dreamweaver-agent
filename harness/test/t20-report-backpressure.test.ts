import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const mode of ["drain", "interrupt", "close", "cancel"] as const) test(`T20 retained report survives ${mode} and a lost acknowledgement`, { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-report-backpressure-"));
  const databasePath = join(directory, "db.sqlite"), credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.requestCancel");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials),
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let rejectReports = true, rejectCode: "LIMIT_EXCEEDED" | "FORBIDDEN" = "LIMIT_EXCEEDED", loseAck = true, calls = 0;
  const reports: Array<{ actionID: string; attemptID: string; assignmentID: string; phase: string; report: unknown; grant: { nodeID: string; incarnation: string; epoch: number } }> = [];
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction") {
      reports.push(request.params);
      if (rejectReports) {
        outgoing.writeHead(rejectCode === "LIMIT_EXCEEDED" ? 413 : 403, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: rejectCode === "LIMIT_EXCEEDED" ? null : request.requestID,
          binding: rejectCode === "LIMIT_EXCEEDED" ? null : request.binding, ok: false,
          error: { code: rejectCode, message: "transport rejected", details: null, disposition: "rejected", retryAfterMs: null } }));
        return;
      }
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined && name !== "host" && name !== "content-length") headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    const text = await response.text();
    if (request.method === "reportAction" && loseAck && response.ok) { loseAck = false; outgoing.destroy(); return; }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(text);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { rejectReports = false; await worker.close({ timeoutMs: 2000 }); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const errors: string[] = [], report = { payload: { kind: "failed" as const, error: { code: "EXPECTED", message: "original", details: null } },
    evidence: { receipt: "effect-once" }, measurements: [{ name: "performed", value: 1, unit: null }] };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError: error => errors.push(error.code) });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) { calls++; provider.apply(context.actionID, "performed"); return report; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start();
  const run = await client.client.submit({ requestKey: `retained-${mode}`, agent: agentRef, input: null, config: null });
  await eventually(() => reports.length > 0 && errors.includes("LIMIT_EXCEEDED"), "report transport resource rejection");
  const first = reports[0]!;
  assert.equal(calls, 1, JSON.stringify({ first, errors }));
  assert.deepEqual(first.report, { kind: "report", value: report });
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [first.actionID])[0]!.n, 0);
  let stopped: Awaited<ReturnType<typeof worker.close>> | undefined;
  if (mode === "cancel") {
    await client.client.requestCancel({ requestKey: "resource-cancel", runID: run.runID, reason: "cancel while report is retained" });
    await eventually(() => { const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [first.actionID])[0];
      return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "cancellation before retained report");
  } else {
    const startStop = performance.now();
    stopped = mode === "close" ? await worker.close({ timeoutMs: 150 }) : await node.stop({ mode, timeoutMs: 150 });
    assert(performance.now() - startStop < 1500, "stop exceeded its deadline by more than scheduling tolerance");
    assert.equal(stopped.stopped, false);
    assert.deepEqual(stopped.remainingActionIDs, [first.actionID]);
  }
  assert.equal(calls, 1);
  assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert(reports.length <= 2, `resource rejection retried too often: ${reports.length}`);
  assert.equal(errors.filter(code => code === "LIMIT_EXCEEDED").length, 1);
  if (mode === "close") {
    const atClose = reports.length;
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(reports.length, atClose);
    assert.deepEqual(await worker.close(), stopped);
    return;
  }
  if (mode === "drain") {
    rejectCode = "FORBIDDEN";
    await eventually(() => errors.includes("FORBIDDEN"), "changed rejection is reported", 3000);
    assert.equal(errors.filter(code => code === "FORBIDDEN").length, 1);
  }
  rejectReports = false;
  await eventually(() => observer.query("SELECT id FROM action_reports WHERE action_id=?", [first.actionID])[0] ?? false, "retained report stored");
  await eventually(() => reports.length >= 3 && !loseAck, "lost receipt retried");
  const final = await node.stop({ mode: mode === "cancel" ? "drain" : mode, timeoutMs: 5000 });
  assert.equal(final.stopped, true);
  const rows = observer.query("SELECT attempt_id,report_json FROM action_reports WHERE action_id=?", [first.actionID]);
  assert.equal(rows.length, 1); assert.equal(rows[0]!.attempt_id, first.attemptID);
  assert.deepEqual(JSON.parse(rows[0]!.report_json as string), first.report);
  const observation = await eventually(() => observer.query("SELECT id,snapshot_json FROM action_observations WHERE action_id=?", [first.actionID])[0] ?? false, "stored observation");
  const observed = JSON.parse(observation.snapshot_json as string);
  assert.equal(observed.attemptID, first.attemptID); assert.deepEqual(observed.reported, report);
  if (mode === "interrupt" || mode === "cancel") assert.equal(observed.acceptedAsOutcome, false);
  const metrics = observer.query("SELECT sample_json FROM action_measurements WHERE observation_id=? ORDER BY ordinal", [observation.id as string]);
  assert.deepEqual(metrics.map(item => JSON.parse(item.sample_json as string)), report.measurements);
  for (const current of reports) {
    assert.equal(current.actionID, first.actionID); assert.equal(current.attemptID, first.attemptID); assert.equal(current.assignmentID, first.assignmentID);
    assert.equal(current.phase, first.phase); assert.deepEqual(current.report, first.report);
    assert.equal(current.grant.nodeID, first.grant.nodeID); assert.equal(current.grant.incarnation, first.grant.incarnation); assert.equal(current.grant.epoch, first.grant.epoch);
  }
  assert.equal(calls, 1);
  t.diagnostic(JSON.stringify({ mode, runID: run.runID, actionID: first.actionID, attemptID: first.attemptID, calls, reports: reports.length }));
});
