import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { CanonicalReportStaging } from "../src/message/canonical-report-staging.js";
import { SQLiteStore, ValueStore } from "../src/persistence/index.js";

test("configured logical quota rejects new staging after restart but preserves an existing reservation", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-value-quota-config-")), path = join(directory, "db.sqlite");
  const auth = new StaticAuthentication([{ token: "worker", grant: { principalID: "worker", roles: ["worker"], operations: [], nodeIDs: ["node"], nodeOperations: ["report"], definitions: [] } }]);
  const seed = new SQLiteStore(path), values = new ValueStore(seed, 300000);
  const nodeHash = createHash("sha256").update(JSON.stringify("node")).digest("hex"), owner = { domainID: seed.domainID, principalID: "worker", nodeID: nodeHash };
  const content = Buffer.from(`"${"x".repeat(119998)}"`), digest = createHash("sha256").update(content).digest("hex");
  const staging = new CanonicalReportStaging(values, 300000);
  await staging.accept(owner, { transferID: "existing", offset: 0, total: content.length, digest }, content.subarray(0, 65536));
  assert.equal(values.verifyReservation(), 120000); seed.close();
  let service = await startCoordinator({ databasePath: path, authentication: auth, limits: { maxValueBytes: 1000 }, valueStore: { maxBytes: 100000, maxConcurrentTransfers: 1, maxPendingTransfers: 0 } }, { enableBoundReportTransfer: true });
  t.after(async () => { await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const post = (transferID: string, body: Uint8Array, total: number, checksum: string) => fetch(`${service.endpoint}/v4/report-control-fragment`, { method: "POST", headers: {
    authorization: "Bearer worker", "content-type": "application/octet-stream", "harness-fragment-version": "4", "harness-node-hash": nodeHash,
    "harness-transfer-id": transferID, "harness-fragment-offset": "0", "harness-fragment-total": String(total), "harness-fragment-sha256": checksum,
  }, body: Uint8Array.from(body) });
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await post("existing", content.subarray(0, 65536), content.length, digest);
    assert.equal(existing.status, 200); assert.equal((await existing.json() as { nextOffset: number }).nextOffset, 65536);
    const extra = Buffer.from("\"" + "y".repeat(1998) + "\"");
    const rejected = await post("new", extra, extra.length, createHash("sha256").update(extra).digest("hex"));
    assert.notEqual(rejected.status, 200);
    assert.equal((await rejected.json() as { error: { code: string } }).error.code, "LIMIT_EXCEEDED");
    if (!attempt) { await service.close(); service = await startCoordinator({ databasePath: path, authentication: auth, limits: { maxValueBytes: 1000 }, valueStore: { maxBytes: 100000, maxConcurrentTransfers: 1, maxPendingTransfers: 0 } }, { enableBoundReportTransfer: true }); }
  }
  const observer = new SQLiteStore(path, { readOnly: true });
  try { assert.equal(observer.query("SELECT reserved_bytes FROM value_capacity")[0]!.reserved_bytes, 120000); }
  finally { observer.close(); }
});

test("invalid quota or admission settings fail before acquiring coordinator authority", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-value-quota-invalid-")), path = join(directory, "db.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const seed = new SQLiteStore(path), epoch = seed.coordinatorEpoch; seed.close();
  const authentication = new StaticAuthentication([{ token: "worker", grant: { principalID: "worker", roles: ["worker"], operations: [], nodeIDs: ["node"], nodeOperations: ["report"], definitions: [] } }]);
  for (const valueStore of [{ maxBytes: 0 }, { maxConcurrentTransfers: 0 }, { maxPendingTransfers: -1 }])
    await assert.rejects(startCoordinator({ databasePath: path, authentication, valueStore }), /Invalid value store configuration/);
  await assert.rejects(startCoordinator({ databasePath: path, authentication, valueStore: { maxBytes: 1 } }), /below an advertised or retained Attempt value limit/);
  const observer = new SQLiteStore(path, { readOnly: true });
  try { assert.equal(observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epoch); }
  finally { observer.close(); }
});

test("configured quota cannot undercut a retained older Attempt limit", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-retained-quota-")), path = join(directory, "db.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SQLiteStore(path), epoch = store.coordinatorEpoch;
  store.commit({ operationID: "old-attempt", kind: "fixture", subjectID: "run", request: {}, writes: [
    { sql: "INSERT INTO runs(id,principal_id,snapshot_json) VALUES(?,?,?)", params: ["run", "alice", { json: null }], expectChanges: 1 },
    { sql: "INSERT INTO actions(id,run_id,action_key,request_json,snapshot_json) VALUES(?,?,?,?,?)", params: ["action", "run", "key", { json: {} }, { json: { checkpoint: { revision: 0, value: null } } }], expectChanges: 1 },
    { sql: "INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", params: ["inc", "node", "worker", "online", 100, 0, { json: {} }], expectChanges: 1 },
    { sql: "INSERT INTO business_attempts(id,action_id,number,epoch,node_id,worker_principal_id,incarnation,started_at) VALUES(?,?,?,?,?,?,?,?)", params: ["attempt", "action", 1, 1, "node", "worker", "inc", 0], expectChanges: 1 },
    { sql: "INSERT INTO action_attempt_state(attempt_id,action_id,mode,recovering,stage,execute_dispatched,dispatch_request_id,report_value_limit) VALUES(?,?,?,?,?,?,?,?)", params: ["attempt", "action", "automatic-recovery", 0, "execute", 1, "dispatch", 150000], expectChanges: 1 },
  ], evidence: null, result: null }); store.close();
  const authentication = new StaticAuthentication([{ token: "worker", grant: { principalID: "worker", roles: ["worker"], operations: [], nodeIDs: ["node"], nodeOperations: ["report"], definitions: [] } }]);
  await assert.rejects(startCoordinator({ databasePath: path, authentication, limits: { maxValueBytes: 1000 }, valueStore: { maxBytes: 100000 } }), /below an advertised or retained Attempt value limit/);
  const observer = new SQLiteStore(path, { readOnly: true });
  try { assert.equal(observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epoch); } finally { observer.close(); }
});
