import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T10 negative control: bypassing execute source receipt and uniqueness duplicates the same report's observation and metrics", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  // This disposable test database alone removes the source uniqueness constraint;
  // the report-processing trigger remains active so the real intake still runs.
  const database = new DatabaseSync(f.databasePath);
  database.exec(`PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON; BEGIN IMMEDIATE;
    DROP TRIGGER report_processing_insert;
    CREATE TABLE action_reports_test (id TEXT PRIMARY KEY,action_id TEXT NOT NULL REFERENCES actions(id),attempt_id TEXT NOT NULL REFERENCES business_attempts(id),
      phase TEXT NOT NULL CHECK(phase IN ('execute','reconcile')),assignment_id TEXT NOT NULL,report_json TEXT NOT NULL CHECK(json_valid(report_json)),
      authority_json TEXT CHECK(authority_json IS NULL OR json_valid(authority_json)),received_at INTEGER NOT NULL,
      report_value_id TEXT REFERENCES value_manifests(id)) STRICT;
    DROP TABLE action_reports;
    ALTER TABLE action_reports_test RENAME TO action_reports;
    CREATE TRIGGER report_processing_insert AFTER INSERT ON action_reports BEGIN INSERT INTO report_processing(report_id,state) VALUES(NEW.id,'new'); END;
    COMMIT;`);
  database.close();
  let replayEnvelope: any, bypass = false, executeCalls = 0;
  const originalQuery = SQLiteStore.prototype.query, originalCommit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
    const rows = originalQuery.call(this, sql, params);
    if (bypass && sql === "SELECT type,subject_id,request_json,result_json FROM history WHERE operation_id=?" && rows[0]?.type === "action.report_received") return [];
    return rows;
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, input: CommitBatch) {
    if (bypass && input.kind === "action.report_received") return originalCommit.call(this, { ...input, operationID: `${input.operationID}:test-bypass` });
    return originalCommit.call(this, input);
  });
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (request.method === "reportAction") replayEnvelope ??= request;
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() {
    executeCalls++; return { payload: { kind: "failed", error: { code: "CONTROLLED", message: "done", details: null } }, evidence: { controlled: true }, measurements: [{ name: "units", value: 1, unit: null }] };
  }, async reconcile() { throw new Error("unexpected reconcile"); } };
  const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } }; } });
  await target.start(); await origin.start();
  const receipt = await client.client.submit({ requestKey: "dedupe-negative", agent: agentRef, input: "input", config: null });
  const action = await eventually(() => {
    const row = f.observer.query("SELECT * FROM actions WHERE run_id=?", [receipt.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).outcome && replayEnvelope ? row : false;
  }, "first report settled");
  const verifyUnique = () => {
    assert.equal(f.observer.query("SELECT * FROM action_reports WHERE action_id=?", [action.id as string]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [action.id as string]).length, 1);
    assert.equal(f.observer.query("SELECT * FROM action_measurements").length, 1);
  };
  const send = async () => {
    const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token" }, body: JSON.stringify({ ...replayEnvelope, requestID: randomUUID() }) });
    return await response.json() as { ok: boolean };
  };
  assert.equal((await send()).ok, true); verifyUnique();
  bypass = true;
  assert.equal((await send()).ok, true);
  await eventually(() => f.observer.query("SELECT * FROM action_observations WHERE action_id=?", [action.id as string]).length === 2, "duplicate observation from bypassed dedupe");
  assert.throws(verifyUnique, error => {
    t.diagnostic(JSON.stringify({ negativeControl: "report-dedupe", baseline: "same source replay kept one observation", mutant: "same source replay created duplicate observation and metrics", detected: true,
      actionID: action.id, assertion: (error as Error).message }));
    return error instanceof assert.AssertionError;
  });
  assert.equal(f.observer.query("SELECT * FROM action_measurements").length, 2);
  assert.equal(executeCalls, 1);
});
