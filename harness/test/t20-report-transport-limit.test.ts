import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const spooled of [false, true]) test(`T20 a report that exceeds the value limit leaves a bounded diagnostic without re-execution (spool=${spooled})`, { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-report-"));
  const databasePath = join(directory, "db.sqlite");
  const providerLog = join(directory, "provider.log");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    limits: { maxPayloadBytes: 4096, maxValueBytes: 5000 }, node: { sessionTTLms: 10000, assignmentTTLms: 2000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  let executeCalls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 },
    ...(spooled ? { reportSpool: { directory: join(directory, "node"), maxBytes: 10000 } } : {}) });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executeCalls++;
    appendFileSync(providerLog, `${context.actionID} ${context.attemptID}\n`, "utf8");
    return { payload: { kind: "succeeded", value: "界".repeat(1800) }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "report-envelope", agent: agentRef, input: null, config: null });
  const action = await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0];
    const view = row && JSON.parse(row.snapshot_json as string);
    return view?.blocked ? view : false;
  }, "oversized report diagnostic");
  assert.equal(executeCalls, 1);
  assert.equal(action.executionCount, 1);
  assert.equal(action.outcome, null);
  assert.equal(readFileSync(providerLog, "utf8"), `${action.id} ${action.latestAttempt.id}\n`);
  const reports = observer.query("SELECT attempt_id,report_json FROM action_reports WHERE action_id=?", [action.id]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.attempt_id, action.latestAttempt.id);
  const report = JSON.parse(reports[0]!.report_json as string);
  assert.equal(report.kind, "diagnostic");
  assert.equal(report.code, "RESULT_CONTRACT_VIOLATION");
  assert.match(report.digest, /^[0-9a-f]{64}$/);
  t.diagnostic(JSON.stringify({ requestKey: "report-envelope", runID: receipt.runID, actionID: action.id, attemptID: action.latestAttempt.id,
    reportDigest: report.digest, providerLog: readFileSync(providerLog, "utf8").trim(), executeCalls }));
});

test("T20 oversized wake frame preserves every committed fact and does not advance the driver", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-frame-"));
  const databasePath = join(directory, "db.sqlite");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    limits: { maxFrameBytes: 1200 }, node: { sessionTTLms: 10000, assignmentTTLms: 2000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const effects: string[] = [];
  let frames = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
    effects.push(input as string);
    return { payload: { kind: "succeeded", value: `${input}:${"界".repeat(180)}` }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    frames++;
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: ["one", "two"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["one", "two"] } };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "frame-bytes", agent: agentRef, input: null, config: null });
  const run = await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    const view = row && JSON.parse(row.snapshot_json as string);
    return view && (view.blocked || frames > 1) ? view : false;
  }, "oversized wake frame");
  assert.equal(run.blocked?.code, "LIMIT_EXCEEDED");
  assert.equal(run.frameCount, 1);
  assert.equal(frames, 1);
  assert.deepEqual(effects.sort(), ["one", "two"]);
  const facts = observer.query("SELECT action_id,outcome_json FROM facts WHERE run_id=?", [receipt.runID]);
  assert.equal(facts.length, 2);
  assert.equal(new Set(facts.map(fact => fact.action_id)).size, 2);
  assert.equal(observer.query("SELECT id FROM frames WHERE run_id=?", [receipt.runID]).length, 1);
  assert.equal(observer.query("SELECT count(*) AS n FROM frame_facts WHERE run_id=?", [receipt.runID])[0]!.n, 0);
  assert.equal((await client.client.getRun({ runID: receipt.runID })).blocked?.code, "LIMIT_EXCEEDED");
  t.diagnostic(JSON.stringify({ requestKey: "frame-bytes", runID: receipt.runID, frameID: observer.query("SELECT id FROM frames WHERE run_id=?", [receipt.runID])[0]!.id,
    actionIDs: facts.map(fact => fact.action_id), providerCalls: effects, frameCount: run.frameCount, blocked: run.blocked.code }));
});

test("T20 lower limits after restart retain the published response budget for an existing Run", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-compat-"));
  const databasePath = join(directory, "db.sqlite");
  const auth = new StaticAuthentication(nodeCredentials());
  let service = await startCoordinator({ databasePath, authentication: auth, limits: { maxResponseBytes: 16384, maxValueBytes: 4096 },
    node: { sessionTTLms: 10000, assignmentTTLms: 2000, heartbeatMs: 200, pollMs: 5 } });
  let worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  let client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "complete", outcome: { kind: "succeeded", value: "界".repeat(600) }, remainingActions: "cancel" };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "compat", agent: agentRef, input: null, config: null });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).outcome ? true : false;
  }, "completed historical run");
  const prior = await client.client.getRun({ runID: receipt.runID });
  assert(Buffer.byteLength(JSON.stringify(prior)) > 1024);
  observer.close();
  await worker.close(); await client.close(); await service.close();
  service = await startCoordinator({ databasePath, authentication: auth, limits: { maxResponseBytes: 1024, maxValueBytes: 128 } });
  worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const info = await client.getInfo();
  assert.equal(info.maxResponseBytes, 16384);
  assert.equal(info.maxValueBytes, 128);
  assert.deepEqual(await client.client.getRun({ runID: receipt.runID }), prior);
  t.diagnostic(JSON.stringify({ requestKey: "compat", runID: receipt.runID, responseBytes: Buffer.byteLength(JSON.stringify(prior)), maxResponseBytes: info.maxResponseBytes, maxValueBytes: info.maxValueBytes }));
});
