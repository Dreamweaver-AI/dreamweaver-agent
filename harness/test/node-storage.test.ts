import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { HarnessError } from "../src/contract/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { migrate } from "../src/persistence/migrations.js";
import { batch, write } from "./fixtures/storage.js";

test("T04 v5 upgrade retains all published checksums and typed node configuration bindings", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-node-storage-"));
  const path = join(directory, "db.sqlite");
  const previous = new DatabaseSync(path);
  migrate(previous, 5);
  const versions = previous.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  previous.close();
  const store = new SQLiteStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.deepEqual(store.query("SELECT * FROM schema_migrations WHERE version<=5 ORDER BY version"), versions);
  const sql = "INSERT INTO node_sessions (incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES (?,?,?,?,?,?,?)";
  assert.throws(() => store.commit(batch("untyped-node", [write(sql, ["inc", "node", "worker", "online", 2000, 1000, "{}"])])),
    error => error instanceof HarnessError && error.info.code === "INVALID_ARGUMENT");
  assert.equal(store.query("SELECT * FROM node_sessions").length, 0);
  store.commit(batch("typed-node", [write(sql, ["inc", "node", "worker", "online", 2000, 1000, { json: { concurrency: { runs: 1, actions: 1 } } }])]));
  assert.deepEqual(JSON.parse(store.query("SELECT configuration_json FROM node_sessions")[0]!.configuration_json as string), { concurrency: { runs: 1, actions: 1 } });
});

test("T04 deadline guards include SQLite lock waiting without invoking host clock under the lock", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-node-deadline-"));
  let locked = false, elapsed = 0;
  const store = new SQLiteStore(join(directory, "db.sqlite"), { clock: { now() { assert.equal(locked, false); return 1000; } } });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const original = DatabaseSync.prototype.exec;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    const result = original.call(this, sql);
    if (sql === "BEGIN IMMEDIATE") { locked = true; elapsed += 500; }
    else if (sql === "ROLLBACK" || sql === "COMMIT") locked = false;
    return result;
  });
  const input = { ...batch("deadline-lock", [write("INSERT INTO definition_catalog (kind,id,version,registered_at) VALUES (?,?,?,?)", ["agent", "test", "1", 1000])]), validBefore: 1500 };
  assert.throws(() => store.commit(input), error => error instanceof HarnessError && error.info.code === "EXECUTION_FENCED");
  assert.equal(store.query("SELECT * FROM definition_catalog").length, 0);
  assert.equal(store.getCommit("deadline-lock"), null);
});

test("T04 a deadline cannot change semantic identity or erase an already determined receipt", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-node-receipt-"));
  const store = new SQLiteStore(join(directory, "db.sqlite"), { clock: { now: () => 1000 } });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const input = batch("determined", [write("INSERT INTO definition_catalog (kind,id,version,registered_at) VALUES (?,?,?,?)", ["agent", "test", "1", 1000])]);
  const first = store.commit(input);
  assert.deepEqual(store.commit({ ...input, validBefore: 0 }), first);
  assert.throws(() => store.commit({ ...input, request: { changed: true }, validBefore: 0 }), error => error instanceof HarnessError && error.info.code === "REQUEST_CONFLICT");
});
