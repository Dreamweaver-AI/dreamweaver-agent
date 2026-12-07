import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { ReportSpool } from "../src/capacity/report-spool.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const cancelled of [false, true]) test(`report retry uses the renewed source grant${cancelled ? " after cancellation" : " while authoritative"}`, { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-report-renew-"));
  const databasePath = join(directory, "db.sqlite"), clock = new ManualClock(1000), credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.requestCancel");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials),
    node: { clock, sessionTTLms: 10000, assignmentTTLms: 1200, heartbeatMs: 200, pollMs: 600 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let originalExpiry = 0, renewalExpiry = 0, calls = 0, releaseRetry = !cancelled;
  const reports: Array<{ actionID: string; attemptID: string; assignmentID: string; phase: string; report: unknown; grant: { incarnation: string; epoch: number; expiresAt: number } }> = [];
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction") {
      reports.push(request.params);
      if (!originalExpiry) { originalExpiry = request.params.grant.expiresAt; clock.advance(1100); outgoing.destroy(); return; }
      if (!releaseRetry) { outgoing.destroy(); return; }
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined && name !== "host" && name !== "content-length") headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    const text = await response.text();
    if (request.method === "renewLease") {
      const envelope = JSON.parse(text); if (originalExpiry && envelope.ok && envelope.result.grant.kind === "action") {
        if (!renewalExpiry) clock.advance(200);
        renewalExpiry = envelope.result.grant.expiresAt;
      }
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(text);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { releaseRetry = true; await worker.close({ timeoutMs: 2000 }); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const report = { payload: { kind: "failed" as const, error: { code: "EXPECTED", message: "original", details: null } }, evidence: { receipt: "one" }, measurements: [{ name: "performed", value: 1, unit: null }] };
  const spoolDirectory = join(directory, "node");
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, reportSpool: { directory: spoolDirectory, maxBytes: 1_000_000 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) { calls++; provider.apply(context.actionID, "performed"); return report; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start(); const run = await client.client.submit({ requestKey: `report-renew-${cancelled}`, agent: agentRef, input: null, config: null });
  await eventually(() => originalExpiry > 0 && renewalExpiry > originalExpiry, "confirmed report lease renewal", 10000);
  const first = reports[0]!; assert(clock.now() > originalExpiry);
  if (cancelled) {
    await client.client.requestCancel({ requestKey: "cancel-renewed-report", runID: run.runID, reason: "stop before retry" });
    await eventually(() => { const row = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [first.actionID])[0];
      return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "cancel barrier");
    releaseRetry = true;
  }
  const stored = await eventually(() => observer.query("SELECT id,attempt_id,report_json,authority_json FROM action_reports WHERE action_id=?", [first.actionID])[0] ?? false, "report stored after renewal", 8000);
  const last = reports.at(-1)!;
  assert(last.grant.expiresAt > originalExpiry, "retry must use a confirmed renewed grant");
  assert.equal(last.attemptID, first.attemptID); assert.equal(last.assignmentID, first.assignmentID); assert.equal(last.phase, first.phase);
  assert.equal(last.grant.epoch, first.grant.epoch); assert.equal(last.grant.incarnation, first.grant.incarnation); assert.deepEqual(last.report, first.report);
  assert.equal(stored.attempt_id, first.attemptID); assert.deepEqual(JSON.parse(stored.report_json as string), { kind: "report", value: report });
  assert.equal(stored.authority_json === null, cancelled);
  const observed = await eventually(() => observer.query("SELECT snapshot_json FROM action_observations WHERE source_id=?", [stored.id as string])[0] ?? false, "report observation");
  const snapshot = JSON.parse(observed.snapshot_json as string); assert.deepEqual(snapshot.reported, report); assert.equal(snapshot.acceptedAsOutcome, !cancelled);
  assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1);
  assert.equal((await node.stop({ mode: "drain", timeoutMs: 5000 })).stopped, true);
  const spool = new ReportSpool(spoolDirectory, 1_000_000, worker.binding, "node-a");
  await spool.validate(worker.binding, "node-a"); assert.equal(spool.next(), null); spool.close();
  t.diagnostic(JSON.stringify({ cancelled, actionID: first.actionID, attemptID: first.attemptID, originalExpiry, renewalExpiry, retriedExpiry: last.grant.expiresAt }));
});
