import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { AsyncReportSpool } from "../../dist/harness/src/capacity/report-spool-async.js";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";
import { readStoredReport } from "./fixtures/report.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }
test("T20 16 MiB Report and another in-flight Action preserve their original leases", { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-large-report-renewal-")), databasePath = join(directory, "db.sqlite");
  const auth = new StaticAuthentication(nodeCredentials()), service = await startCoordinator({ databasePath, authentication: auth,
    limits: { maxPayloadBytes: 10000, maxValueBytes: 17 * 1024 * 1024, maxFrameBytes: 1_000_000, maxResponseBytes: 10000 },
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const renewals: Array<{ actionID: string; attemptID: string; epoch: number; at: number }> = [], dispatches: any[] = [], saves: Array<{ actionID: string; ms: number; end: number }> = [];
  const originalSave = AsyncReportSpool.prototype.save;
  t.mock.method(AsyncReportSpool.prototype, "save", async function(this: AsyncReportSpool, ...args: Parameters<AsyncReportSpool["save"]>) {
    const begin = performance.now(); try { return await originalSave.apply(this, args); } finally { saves.push({ actionID: args[1].actionID, ms: performance.now() - begin, end: performance.now() }); }
  });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
    const request = incoming.url === "/v1/node" ? JSON.parse(body.toString()) : null;
    if (request?.method === "dispatchAction") dispatches.push(request.params);
    const headers: Record<string, string> = {}; for (const [name, value] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof value === "string") headers[name] = value;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body }); const bytes = Buffer.from(await response.arrayBuffer());
    if (request?.method === "renewLease") { const envelope = JSON.parse(bytes.toString()); if (envelope.ok && request.params.grant.kind === "action") renewals.push({ actionID: request.params.grant.subjectID, attemptID: request.params.grant.attemptID, epoch: request.params.grant.epoch, at: performance.now() }); }
    const returned: Record<string, string> = {}; for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) returned[name] = value;
    outgoing.writeHead(response.status, returned); outgoing.end(bytes);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const releaseLarge = deferred<void>(), releaseSmall = deferred<void>(); const lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable();
  t.after(async () => { releaseLarge.resolve(); releaseSmall.resolve(); lag.disable(); await worker.close({ timeoutMs: 1000 }); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  let calls = 0; const tasks = new Map<string, { actionID: string; attemptID: string; signal: AbortSignal }>();
  const large = "x".repeat(16 * 1024 * 1024), node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 }, reportSpool: { directory: join(directory, "node"), maxBytes: 40 * 1024 * 1024 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    calls++; const which = input as string; tasks.set(which, { actionID: context.actionID, attemptID: context.attemptID, signal: context.signal }); provider.apply(context.actionID, which);
    if (which === "large") { await releaseLarge.promise; return { payload: { kind: "succeeded", value: large }, evidence: null, measurements: [] }; }
    await releaseSmall.promise; return { payload: { kind: "succeeded", value: "small" }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: ["large", "small"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["large", "small"] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "large-report-renewal", agent: agentRef, input: null, config: null });
  await eventually(() => tasks.size === 2, "both original Action executions", 10000);
  const a = tasks.get("large")!, b = tasks.get("small")!;
  const before = await eventually(() => renewals.find(item => item.actionID === b.actionID && item.attemptID === b.attemptID) ?? false, "second Action renewed before report", 10000);
  const dispatchA = dispatches.find(item => item.actionID === a.actionID), dispatchB = dispatches.find(item => item.actionID === b.actionID); assert(dispatchA && dispatchB);
  assert.equal(before.epoch, dispatchB.grant.epoch); releaseLarge.resolve();
  const report = await eventually(() => observer.query("SELECT id,attempt_id,authority_json FROM action_reports WHERE action_id=?", [a.actionID])[0] ?? false, "large report admitted", 15000);
  assert.equal(report.attempt_id, a.attemptID); assert.notEqual(report.authority_json, null, "large Report must retain valid authority");
  const save = saves.find(item => item.actionID === a.actionID); assert(save);
  await eventually(() => renewals.some(item => item.actionID === b.actionID && item.at > save.end) || false, "second Action renewed after spool save", 5000)
    .catch(error => { t.diagnostic(JSON.stringify({ runID: run.runID, largeActionID: a.actionID, largeAttemptID: a.attemptID, smallActionID: b.actionID,
      smallAttemptID: b.attemptID, originalLargeEpoch: dispatchA.grant.epoch, originalSmallEpoch: dispatchB.grant.epoch, spoolSaveMs: save.ms,
      eventLoopMaxMs: lag.max / 1e6, eventLoopP99Ms: lag.percentile(99) / 1e6, smallAborted: b.signal.aborted,
      smallRenewals: renewals.filter(item => item.actionID === b.actionID), smallLease: observer.query("SELECT epoch,released,attempt_id,expires_at FROM business_leases WHERE kind='action' AND subject_id=?", [b.actionID])[0],
      now: Date.now(), providerEffects: provider.records().effects.length, providerRequests: provider.records().requests.length })); throw error; });
  assert.equal(b.signal.aborted, false, "spool save must not expire the other Action context");
  const lease = observer.query("SELECT epoch,released,attempt_id,expires_at FROM business_leases WHERE kind='action' AND subject_id=?", [b.actionID])[0]!;
  assert.equal(lease.epoch, dispatchB.grant.epoch); assert.equal(lease.attempt_id, b.attemptID); assert.equal(lease.released, 0);
  assert.equal(calls, 2); assert.equal(provider.records().effects.length, 2); assert.equal(provider.records().requests.length, 2);
  releaseSmall.resolve();
  await eventually(() => observer.query("SELECT id FROM action_reports WHERE action_id=?", [b.actionID])[0] ?? false, "second original report admitted", 10000);
  const persisted = observer.query("SELECT * FROM action_reports WHERE id=?", [report.id as string])[0]!;
  assert.deepEqual(readStoredReport(observer, persisted), { kind: "report", value: { payload: { kind: "succeeded", value: large }, evidence: null, measurements: [] } });
  t.diagnostic(JSON.stringify({ runID: run.runID, largeActionID: a.actionID, largeAttemptID: a.attemptID, smallActionID: b.actionID, smallAttemptID: b.attemptID,
    largeEpoch: dispatchA.grant.epoch, smallEpoch: dispatchB.grant.epoch, reportBytes: Buffer.byteLength(large), spoolSaveMs: save.ms,
    eventLoopMaxMs: lag.max / 1e6, eventLoopP99Ms: lag.percentile(99) / 1e6, smallRenewals: renewals.filter(item => item.actionID === b.actionID), providerEffects: provider.records().effects.length }));
});
