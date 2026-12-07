import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "../test/fixtures/node.js";

const oldRoot = process.env.T20_OLD_SDK_ROOT;
if (!oldRoot) throw new Error("T20_OLD_SDK_ROOT must point to the isolated v24 package build");
const oldBootstrap = await import(pathToFileURL(join(oldRoot, "dist/harness/src/bootstrap.js")).href);
const oldMessage = await import(pathToFileURL(join(oldRoot, "dist/harness/src/message/index.js")).href);
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

for (const alreadyReceived of [true, false]) {
  test(`T20 true v24 migration with ${alreadyReceived ? "durable report receipt" : "unreceived original report"}`, { timeout: 20000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "harness-real-v24-")), databasePath = join(directory, "coordinator.sqlite");
    const provider = new DatabaseSync(join(directory, "provider.sqlite"));
    provider.exec("CREATE TABLE effects(action_id TEXT,attempt_id TEXT,receipt TEXT) STRICT");
    const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory", "client.getAction");
    const oldAuth = new oldMessage.StaticAuthentication(credentials), newAuth = new StaticAuthentication(credentials);
    const opts = { sessionTTLms: 120000, assignmentTTLms: 30000, heartbeatMs: 1000, pollMs: 5 };
    let service = await oldBootstrap.startCoordinator({ databasePath, authentication: oldAuth, limits: { maxPayloadBytes: 10000, maxValueBytes: 5000, maxResponseBytes: 20000 }, node: opts });
    const reportCaptured = deferred<{ body: string; params: any }>(), releaseReport = deferred<void>(); let captured = false;
    const proxy = createServer(async (incoming, outgoing) => {
      try {
        const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
        if (request.method === "reportAction" && !captured) { captured = true; reportCaptured.resolve({ body: body.toString(), params: request.params }); if (!alreadyReceived) await releaseReport.promise; }
        const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization! }, body });
        const responseBody = await response.text(); outgoing.writeHead(response.status, { "content-type": "application/json" }); outgoing.end(responseBody);
      } catch { outgoing.destroy(); }
    });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    const address = proxy.address(); assert(address && typeof address !== "string");
    const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
    const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
    t.after(async () => { releaseReport.resolve(); await worker.close(); await client.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); provider.close(); rmSync(directory, { recursive: true, force: true }); });
    const report = { payload: { kind: "succeeded" as const, value: "界".repeat(1000) }, evidence: { receipt: "provider-receipt" }, measurements: [{ name: "once", value: 1, unit: null }] };
    const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["effect"] } }; } });
    node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) { provider.prepare("INSERT INTO effects VALUES(?,?,?)").run(context.actionID, context.attemptID, "provider-receipt"); return report; } }, { create() { return {}; } });
    if (alreadyReceived) {
      const db = new DatabaseSync(databasePath);
      db.exec("CREATE TRIGGER fixture_hold_report BEFORE UPDATE OF state ON report_processing WHEN OLD.state='new' AND NEW.state='validation' BEGIN SELECT RAISE(ABORT,'hold original report'); END"); db.close();
    }
    await node.start(); const receipt = await client.client.submit({ requestKey: `real-v24-${alreadyReceived}`, agent: agentRef, input: null, config: null });
    const original = await reportCaptured.promise;
    let db = new DatabaseSync(databasePath);
    assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 24);
    assert(!db.prepare("PRAGMA table_info(action_attempt_state)").all().some(item => item.name === "report_value_limit"));
    if (alreadyReceived) await eventually(() => db.prepare("SELECT id FROM action_reports WHERE action_id=? AND attempt_id=?").get(original.params.actionID, original.params.attemptID) ?? false, "v24 durable report");
    const originalReportID = alreadyReceived ? db.prepare("SELECT id FROM action_reports WHERE action_id=? AND attempt_id=?").get(original.params.actionID, original.params.attemptID)!.id : null;
    db.close(); await service.close();
    if (alreadyReceived) { db = new DatabaseSync(databasePath); db.exec("DROP TRIGGER fixture_hold_report"); db.close(); }
    service = await startCoordinator({ databasePath, authentication: newAuth, limits: { maxPayloadBytes: 10000, maxValueBytes: 128, maxResponseBytes: 20000 }, node: opts });
    db = new DatabaseSync(databasePath); assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 25);
    assert.equal(db.prepare("SELECT report_value_limit FROM action_attempt_state WHERE attempt_id=?").get(original.params.attemptID)!.report_value_limit, null);
    if (!alreadyReceived) {
      const forged = JSON.parse(original.body); forged.requestID = "forged-report"; forged.params.grant.epoch += 1;
      const response = await fetch(`${service.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify(forged) });
      const rejection = await response.json() as { ok: boolean; error?: { code: string } }; assert.equal(rejection.ok, false); assert.equal(rejection.error?.code, "FORBIDDEN");
      assert.equal(db.prepare("SELECT COUNT(*) n FROM action_reports WHERE action_id=?").get(original.params.actionID)!.n, 0);
      releaseReport.resolve();
    }
    const row = await eventually(() => db.prepare("SELECT id,attempt_id,report_json FROM action_reports WHERE action_id=? AND attempt_id=?").get(original.params.actionID, original.params.attemptID) ?? false, "original report preserved");
    assert.equal(row.attempt_id, original.params.attemptID); if (alreadyReceived) assert.equal(row.id, originalReportID);
    assert.deepEqual(JSON.parse(row.report_json as string), { kind: "report", value: report });
    const replay = JSON.parse(original.body); replay.requestID = "original-report-replay";
    const replayResponse = await fetch(`${service.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify(replay) });
    assert.equal((await replayResponse.json() as { ok: boolean }).ok, true);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM action_reports WHERE action_id=? AND attempt_id=?").get(original.params.actionID, original.params.attemptID)!.n, 1);
    if (alreadyReceived) {
      const observed = await eventually(() => db.prepare("SELECT id,snapshot_json FROM action_observations WHERE source_id=?").get(row.id) ?? false, "v24 report observed");
      assert.deepEqual(JSON.parse(observed.snapshot_json as string).reported, report);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM action_measurements WHERE observation_id=?").get(observed.id)!.n, 1);
    } else {
      assert.equal(db.prepare("SELECT state FROM report_processing WHERE report_id=?").get(row.id)!.state, "deferred");
      assert.equal(db.prepare("SELECT COUNT(*) n FROM action_observations WHERE source_id=?").get(row.id)!.n, 0);
      const reader = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
      try { const history = await reader.client.getHistory({ subject: { kind: "action", actionID: original.params.actionID } }); assert(history.items.some(event => event.type === "action.report_limit_unknown")); }
      finally { await reader.close(); }
    }
    assert.equal(provider.prepare("SELECT COUNT(*) n FROM effects").get()!.n, 1);
    t.diagnostic(JSON.stringify({ alreadyReceived, requestKey: `real-v24-${alreadyReceived}`, runID: receipt.runID, actionID: original.params.actionID, attemptID: original.params.attemptID, originalReportID, finalReportID: row.id, provider: provider.prepare("SELECT * FROM effects").all() }));
    db.close();
  });
}
