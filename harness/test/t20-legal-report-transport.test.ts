import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { constants as bufferConstants } from "node:buffer";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { startRPCServer } from "../src/message/server.js";
import { nodeDataLimit } from "../src/message/limits.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 a legal report larger than public P survives node transport with its original identity", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-legal-transport-"));
  const databasePath = join(directory, "db.sqlite"), providerLog = join(directory, "provider.log");
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getAction");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials),
    limits: { maxPayloadBytes: 4096, maxValueBytes: 5000 }, node: { sessionTTLms: 10000, assignmentTTLms: 2000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const report = { payload: { kind: "succeeded" as const, value: "界".repeat(1450) }, evidence: { receipt: "independent" },
    measurements: [{ name: "performed", value: 1, unit: null }] };
  const checkpoint = { value: "界".repeat(1400) };
  const reportBytes = Buffer.byteLength(JSON.stringify(report));
  assert(reportBytes > 4096 && reportBytes <= 5000);
  let calls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError: error => t.diagnostic(`node error: ${error.code}: ${error.message}`) });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; await context.saveCheckpoint(checkpoint);
    appendFileSync(providerLog, `${context.actionID} ${context.attemptID}\n`, "utf8"); return report;
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "legal-report-over-p", agent: agentRef, input: null, config: null });
  const action = await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0];
    const view = row && JSON.parse(row.snapshot_json as string);
    return view && (view.outcome || view.blocked) ? view : false;
  }, "report settlement or diagnostic");
  assert.deepEqual(action.outcome, report.payload);
  assert.equal(action.blocked, null);
  assert.equal(calls, 1);
  assert.equal(action.executionCount, 1);
  assert.deepEqual(action.checkpoint.value, checkpoint);
  assert.equal(readFileSync(providerLog, "utf8"), `${action.id} ${action.latestAttempt.id}\n`);
  const rows = observer.query("SELECT attempt_id,report_json FROM action_reports WHERE action_id=?", [action.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.attempt_id, action.latestAttempt.id);
  assert.deepEqual(JSON.parse(rows[0]!.report_json as string), { kind: "report", value: report });
  assert.deepEqual((await client.client.getAction({ actionID: action.id })).latestObservation?.reported, report);
  const samples = observer.query("SELECT m.sample_json FROM action_measurements m JOIN action_observations o ON o.id=m.observation_id WHERE o.action_id=? ORDER BY m.ordinal", [action.id]);
  assert.deepEqual(samples.map(row => JSON.parse(row.sample_json as string)), report.measurements);
  const publicBody = JSON.stringify({ protocolVersion: "harness/1", requestID: "x".repeat(4096), binding: null, method: "session.getInfo", params: {} });
  const publicOversize = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer alice-token" }, body: publicBody });
  assert.equal(publicOversize.status, 413);
  assert.equal((await publicOversize.json() as { error: { code: string } }).error.code, "LIMIT_EXCEEDED");
  const registration = JSON.stringify({ protocolVersion: "harness/1", requestID: "oversized-registration", binding: worker.binding, method: "register",
    params: { nodeID: "n".repeat(4096), incarnation: "fixture", definitions: [], concurrency: { runs: 1, actions: 1 }, policies: [] } });
  const nodeOversize = await fetch(`${service.endpoint}/v1/node`, { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: registration });
  assert.equal(nodeOversize.status, 413);
  assert.equal((await nodeOversize.json() as { error: { code: string } }).error.code, "LIMIT_EXCEEDED");
  t.diagnostic(JSON.stringify({ requestKey: "legal-report-over-p", runID: receipt.runID, actionID: action.id, attemptID: action.latestAttempt.id,
    reportBytes, maxPayloadBytes: 4096, maxValueBytes: 5000, calls, publicOversize: publicOversize.status, nodeRegistrationOversize: nodeOversize.status,
    provider: readFileSync(providerLog, "utf8").trim() }));
});

test("T20 private node transport enforces its exact finite byte boundary", async t => {
  const maximumResponse = Math.floor((bufferConstants.MAX_STRING_LENGTH - 4096 - 5) / 4);
  assert(nodeDataLimit(1, 1, maximumResponse) <= bufferConstants.MAX_STRING_LENGTH);
  assert(nodeDataLimit(1, 1, maximumResponse + 1) > bufferConstants.MAX_STRING_LENGTH, "canonical fragments are not bounded by one encoded string");
  assert.equal(nodeDataLimit(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.throws(() => nodeDataLimit(0, 1, 1));
  const limit = nodeDataLimit(1024, 1024, 1024);
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000,
    maxFrames: 1000, maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 1024, maxValueBytes: 1024,
    maxFrameBytes: 1024, maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  let dispatched = 0;
  const server = await startRPCServer({ domainInfo: info, authentication: new StaticAuthentication(nodeCredentials()), assertAuthority() {}, handle() {},
    handleNode() { dispatched++; return { stored: true }; } });
  t.after(() => server.close());
  const binding = { domainID: "domain", principalID: "worker" };
  const grant = { kind: "action", subjectID: "action", nodeID: "node-a", workerPrincipalID: "worker", incarnation: "incarnation",
    epoch: 1, expiresAt: 1000, attemptID: "attempt", attemptNumber: 1 };
  const body = (value: string) => JSON.stringify({ protocolVersion: "harness/1", requestID: "boundary", binding, method: "reportAction",
    params: { nodeID: "node-a", incarnation: "incarnation", grant, actionID: "action", attemptID: "attempt", assignmentID: "attempt",
      phase: "execute", report: { kind: "report", value } } });
  const padding = limit - Buffer.byteLength(body(""));
  assert(padding > 0);
  const exact = body("x".repeat(padding));
  assert.equal(Buffer.byteLength(exact), limit);
  const send = (contents: string) => fetch(`${server.endpoint}/v1/node`, { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: contents });
  const accepted = await send(exact);
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json() as { ok: boolean }).ok, true);
  const over = body("x".repeat(padding + 1));
  assert.equal(Buffer.byteLength(over), limit + 1);
  const rejected = await send(over);
  assert.equal(rejected.status, 413);
  assert.equal(dispatched, 1);
  t.diagnostic(JSON.stringify({ privateLimitBytes: limit, exactBytes: Buffer.byteLength(exact), rejectedBytes: Buffer.byteLength(over), dispatched }));
});
