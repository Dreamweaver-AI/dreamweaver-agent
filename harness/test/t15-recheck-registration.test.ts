import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { NodeService } from "../src/capacity/index.js";
import { type NodeRPCRequest } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { migrate } from "../src/persistence/migrations.js";
import { capacityRef } from "./fixtures/node.js";

test("T15 conflicting fixed Capacity capability registrations compete under the write lock", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-recheck-register-"));
  const store = new SQLiteStore(join(directory, "db.sqlite")); t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const nodes = new NodeService(store);
  const envelope = (nodeID: string, supported: boolean) => ({ protocolVersion: "harness/1", requestID: nodeID, binding: { domainID: store.domainID, principalID: "worker" }, method: "register", params: { nodeID, incarnation: `inc-${nodeID}`, definitions: [{ kind: "capacity", ref: capacityRef, supportsReconcile: supported }], concurrency: { runs: 1, actions: 1 }, policies: [] } }) as NodeRPCRequest;
  const original = SQLiteStore.prototype.commit; let injected = false;
  t.mock.method(SQLiteStore.prototype, "commit", async function(this: SQLiteStore, batch: CommitBatch) {
    if (!injected && batch.kind === "node.registered" && batch.subjectID === "node-a") { injected = true; await nodes.handle(envelope("node-b", false), "worker"); }
    return original.call(this, batch);
  });
  await assert.rejects(Promise.resolve(nodes.handle(envelope("node-a", true), "worker")), (error: unknown) => (error as { info?: { code?: string } }).info?.code === "DUPLICATE_DEFINITION");
  assert.equal(injected, true);
  assert.deepEqual(store.query("SELECT id,version,supported FROM capacity_reconciliation_support").map(row => ({ ...row })), [{ id: capacityRef.id, version: capacityRef.version, supported: 0 }]);
  assert.equal(store.query("SELECT node_id FROM node_sessions WHERE node_id='node-a'").length, 0);
  assert.equal(store.query("SELECT node_id FROM node_sessions WHERE node_id='node-b'").length, 1);
});

test("T15 upgrade backfills known support and keeps older declarations unknown", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-recheck-upgrade-"));
  const path = join(directory, "db.sqlite"), db = new DatabaseSync(path); t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  migrate(db, 20);
  const old = db.prepare("SELECT checksum FROM schema_migrations ORDER BY version").all();
  const insert = db.prepare("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,'offline',1,1,?)");
  insert.run("a", "a", "worker", JSON.stringify({ definitions: [{ kind: "capacity", ref: capacityRef, supportsReconcile: true }] }));
  insert.run("b", "b", "worker", JSON.stringify({ definitions: [{ kind: "capacity", ref: { id: "legacy", version: "1" } }] }));
  migrate(db);
  assert.deepEqual(db.prepare("SELECT checksum FROM schema_migrations WHERE version<=20 ORDER BY version").all(), old);
  assert.equal(db.prepare("SELECT supported FROM capacity_reconciliation_support WHERE id=? AND version=?").get(capacityRef.id, capacityRef.version)!.supported, 1);
  assert.equal(db.prepare("SELECT supported FROM capacity_reconciliation_support WHERE id='legacy'").get(), undefined);
  assert.throws(() => db.prepare("UPDATE capacity_reconciliation_support SET supported=0 WHERE id=?").run(capacityRef.id), /immutable/);
});
