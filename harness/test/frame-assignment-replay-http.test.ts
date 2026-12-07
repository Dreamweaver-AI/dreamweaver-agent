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
import { ManualClock } from "./fixtures/control.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("referenced frame claim and driver report recover their original identities after lost ACKs", { timeout: 20_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-frame-ack-")), databasePath = join(directory, "coordinator.sqlite");
  const authentication = new StaticAuthentication(nodeCredentials()), clock = new ManualClock(1_000);
  const service = await startCoordinator({ databasePath, authentication, node: { clock, sessionTTLms: 20_000, assignmentTTLms: 5_000, heartbeatMs: 100, pollMs: 1 },
    limits: { maxResponseBytes: 10_000, maxValueBytes: 120_000 } }, { enableBoundReportTransfer: true });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const claims: Array<{ requestID: string; params: any }> = [], reports: Array<{ requestID: string; params: any }> = [];
  let lostClaim = false, lostReport = false, claimIdentity = "", frameID = "";
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
    const request = incoming.url === "/v1/node" ? JSON.parse(body.toString("utf8")) : null;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof value === "string") headers[name] = value;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body }); const bytes = Buffer.from(await response.arrayBuffer());
    if (request?.method === "claim") {
      const receipt = observer.query("SELECT result_json FROM history WHERE type='validation.claimed' AND json_extract(request_json,'$.claimRequestID')=?", [request.params.claimRequestID])[0];
      const assignment = receipt ? JSON.parse(receipt.result_json as string).assignment : null;
      if (assignment?.encoding === "frame-assignment-v1" && assignment.assignment?.driver === true
          && (!claimIdentity || request.params.claimRequestID === claimIdentity)) {
        frameID = assignment.frameID; claimIdentity = request.params.claimRequestID;
        claims.push({ requestID: request.requestID, params: request.params });
        if (!lostClaim && response.status === 200) { lostClaim = true; outgoing.destroy(); return; }
      }
    }
    if (request?.method === "report" && request.params.assignment?.driver && request.params.assignment.jobID === frameID) {
      reports.push({ requestID: request.requestID, params: request.params });
      if (!lostReport && response.status === 200) { lostReport = true; outgoing.destroy(); return; }
    }
    const returned: Record<string, string> = {};
    for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) returned[name] = value;
    outgoing.writeHead(response.status, returned); outgoing.end(bytes);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 }, reportSpool: { directory: join(directory, "node"), maxBytes: 2_000_000 } });
  let release!: () => void, held = false, calls = 0, driverCalls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    calls++; if (input === "hold") { held = true; await gate; }
    provider.apply(context.actionID, input === "large" ? "large" : "hold");
    return { payload: { kind: "succeeded", value: input === "large" ? "值".repeat(30_000) : "held" }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "after", state: null },
      actions: ["large", "hold"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })),
      wait: { all: ["large", "hold"], timeoutMs: 500 } };
    driverCalls++; assert.equal(input.wake.kind, "timeout");
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  t.after(async () => { release(); await worker.close({ timeoutMs: 1000 }); await client.close(); observer.close(); provider.close(); await service.close();
    proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  await node.start(); const run = await client.client.submit({ requestKey: "frame-ack-loss", agent: agentRef, input: null, config: null });
  const wait = await eventually(() => {
    const row = observer.query("SELECT * FROM waits WHERE run_id=?", [run.runID])[0];
    return row && held && observer.query("SELECT id FROM facts WHERE run_id=?", [run.runID]).length === 1 ? row : false;
  }, "large fact and pending Action");
  clock.advance((wait.deadline_at as number) - clock.now());
  await eventually(() => reports.length >= 2 && lostClaim && lostReport, "both original claim and report retried", 10_000);
  await eventually(() => { const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "succeeded"; }, "run completed", 10_000);
  assert.ok(claims.length >= 2); assert.deepEqual(claims[0]!.params, claims[1]!.params); assert.equal(claims[0]!.params.claimRequestID, claimIdentity);
  assert.deepEqual(reports[0]!.params, reports[1]!.params); assert.equal(reports[0]!.params.assignment.jobID, frameID);
  assert.equal(reports[0]!.params.assignment.assignmentID, reports[1]!.params.assignment.assignmentID);
  assert.equal(driverCalls, 1); assert.equal(calls, 2);
  const claimed = observer.query("SELECT result_json FROM history WHERE type='validation.claimed' AND json_extract(request_json,'$.claimRequestID')=?", [claimIdentity]);
  assert.equal(claimed.length, 1); assert.equal(JSON.parse(claimed[0]!.result_json as string).assignment.frameID, frameID);
  assert.equal((claimed[0]!.result_json as string).includes("值".repeat(30_000)), false);
  const received = observer.query("SELECT request_json FROM history WHERE type='driver.reported' AND subject_id=?", [frameID]);
  assert.equal(received.length, 1); assert.equal((received[0]!.request_json as string).includes("值".repeat(30_000)), false);
  const effects = provider.records(); assert.equal(effects.requests.filter(item => item.value === "large").length, 1); assert.equal(effects.effects.filter(item => item.value === "large").length, 1);
  t.diagnostic(JSON.stringify({ runID: run.runID, waitID: wait.id, frameID, claimRequestID: claimIdentity,
    assignmentID: reports[0]!.params.assignment.assignmentID, claimAttempts: claims.length, reportAttempts: reports.length }));
});
