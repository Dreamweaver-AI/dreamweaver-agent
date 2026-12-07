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

for (const failure of ["interrupted", "forbidden", "serialization", "transport-serialization"] as const) test(`retains original report after first ${failure}`, { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-report-first-failure-"));
  const databasePath = join(directory, "db.sqlite");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let rejectReports = failure === "interrupted" || failure === "forbidden", calls = 0, release!: () => void;
  const originalStringify = JSON.stringify;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const reports: Array<{ actionID: string; attemptID: string; assignmentID: string; phase: string; report: unknown; grant: { incarnation: string; epoch: number } }> = [];
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction") {
      reports.push(request.params);
      if (rejectReports && failure === "interrupted") { await barrier; outgoing.destroy(); return; }
      if (rejectReports) {
        outgoing.writeHead(403, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: request.requestID, binding: request.binding, ok: false,
          error: { code: "FORBIDDEN", message: "temporarily revoked", details: null, disposition: "rejected", retryAfterMs: null } }));
        return;
      }
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined && name !== "host" && name !== "content-length") headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(await response.text());
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { JSON.stringify = originalStringify; rejectReports = false; release(); await worker.close({ timeoutMs: 2000 }); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const errors: string[] = [], value = { payload: { kind: "failed" as const, error: { code: "EXPECTED", message: "original", details: null } },
    evidence: { receipt: "effect-once" }, measurements: [{ name: "performed", value: 1, unit: null }] };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError: error => errors.push(error.code) });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; provider.apply(context.actionID, "performed");
    let encoded = 0;
    if (failure === "serialization" || failure === "transport-serialization") JSON.stringify = ((item: unknown, ...args: unknown[]) => {
      if (item === "original" && ++encoded === (failure === "serialization" ? 1 : 2)) { JSON.stringify = originalStringify; throw new RangeError("simulated serialization resource failure"); }
      return (originalStringify as (...params: unknown[]) => string)(item, ...args);
    }) as typeof JSON.stringify;
    return value;
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start();
  const run = await client.client.submit({ requestKey: `report-first-${failure}`, agent: agentRef, input: null, config: null });
  await eventually(() => reports.length > 0 && (failure !== "forbidden" || errors.includes("FORBIDDEN")), "first failed report");
  const first = reports[0]!;
  assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1); assert.deepEqual(first.report, { kind: "report", value });
  if (failure === "serialization" || failure === "transport-serialization") {
    assert(errors.includes("INTERNAL_ERROR"));
    assert.equal((await node.stop({ mode: "drain", timeoutMs: 5000 })).stopped, true);
    const stored = await eventually(() => observer.query("SELECT report_json FROM action_reports WHERE action_id=?", [first.actionID])[0] ?? false, "report after serialization recovery");
    assert.deepEqual(JSON.parse(stored.report_json as string), first.report);
    return;
  }
  const stopped = await node.stop({ mode: "interrupt", timeoutMs: 200 });
  assert.equal(stopped.stopped, false); assert.deepEqual(stopped.remainingActionIDs, [first.actionID]);
  rejectReports = false; release();
  const stored = await eventually(() => observer.query("SELECT id,attempt_id,report_json FROM action_reports WHERE action_id=?", [first.actionID])[0] ?? false, "original report after transport recovery", 5000);
  assert.equal(stored.attempt_id, first.attemptID); assert.deepEqual(JSON.parse(stored.report_json as string), first.report);
  const observation = await eventually(() => observer.query("SELECT snapshot_json FROM action_observations WHERE source_id=?", [stored.id as string])[0] ?? false, "late observation");
  const snapshot = JSON.parse(observation.snapshot_json as string);
  assert.deepEqual(snapshot.reported, value); assert.deepEqual(snapshot.measurements, value.measurements); assert.equal(snapshot.acceptedAsOutcome, false);
  for (const retry of reports) { assert.equal(retry.actionID, first.actionID); assert.equal(retry.attemptID, first.attemptID); assert.equal(retry.assignmentID, first.assignmentID);
    assert.equal(retry.phase, first.phase); assert.deepEqual(retry.report, first.report); assert.equal(retry.grant.incarnation, first.grant.incarnation); assert.equal(retry.grant.epoch, first.grant.epoch); }
  assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1); assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 5000 })).stopped, true);
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: first.actionID, attemptID: first.attemptID, failure, calls }));
});
