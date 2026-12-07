import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SQLiteStore } from "../src/persistence/index.js";
import { batch, seed, write } from "./fixtures/storage.js";

const uncertain = (error: unknown) => (error as { info?: { disposition?: string } }).info?.disposition === "uncertain";
for (const boundary of ["before", "after", "active"] as const) test(`T16 frozen store closes and reopens after ${boundary} COMMIT uncertainty`, t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t16-reopen-"));
  const store = new SQLiteStore(join(directory, "db.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  seed(store); const oldEpoch = store.coordinatorEpoch;
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT") { if (boundary === "after") exec.call(this, sql); throw new Error(`injected ${boundary} COMMIT`); }
    if (boundary === "active" && sql === "ROLLBACK") throw new Error("injected rollback failure");
    return exec.call(this, sql);
  });
  const operationID = `recover-${boundary}`;
  assert.throws(() => store.commit(batch(operationID, [write("UPDATE runs SET revision=1 WHERE id='run-1'")])), uncertain);
  assert.equal(store.requiresRecovery, true);
  if (boundary === "active") assert.throws(() => store.getCommit(operationID), uncertain);
  t.mock.restoreAll();
  assert.deepEqual(store.recoverAuthority(), { oldEpoch, newEpoch: oldEpoch + 1 });
  assert.deepEqual(store.recoverAuthority(), { oldEpoch, newEpoch: oldEpoch + 1 });
  assert.equal(store.requiresRecovery, true); assert.equal(store.coordinatorEpoch, oldEpoch + 1);
  const independent = new DatabaseSync(join(directory, "db.sqlite"));
  assert.equal(independent.prepare("SELECT coordinator_epoch FROM domain WHERE singleton=1").get()!.coordinator_epoch, oldEpoch + 1);
  independent.exec("BEGIN IMMEDIATE"); independent.exec("ROLLBACK"); independent.close();
  assert.throws(() => store.assertAuthority(), uncertain);
  assert.throws(() => store.commit(batch("must-remain-frozen", [])), uncertain);
  assert.equal(!!store.getCommit(operationID), boundary === "after");
  assert.equal(store.query("SELECT revision FROM runs WHERE id='run-1'")[0]!.revision, boundary === "after" ? 1 : 0);
  store.finishRecovery(); assert.equal(store.requiresRecovery, false); store.assertAuthority();
  store.commit(batch("after-recovery", []));
});

test("T16 failed old close retains frozen state until old path is closed", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t16-close-"));
  const store = new SQLiteStore(join(directory, "db.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  seed(store); const oldEpoch = store.coordinatorEpoch; store.freezeForRecovery();
  const close = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, "close", function(this: DatabaseSync) { throw new Error("injected close failure"); });
  assert.throws(() => store.recoverAuthority(), uncertain); assert.equal(store.coordinatorEpoch, oldEpoch); assert.equal(store.requiresRecovery, true);
  assert.throws(() => store.commit(batch("closed-failed", [])), uncertain);
  t.mock.restoreAll();
  assert.deepEqual(store.recoverAuthority(), { oldEpoch, newEpoch: oldEpoch + 1 }); store.finishRecovery();
  void close;
});

test("T16 frozen store cannot steal a newer coordinator epoch", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t16-takeover-")), path = join(directory, "db.sqlite");
  const old = new SQLiteStore(path); seed(old); old.freezeForRecovery();
  const current = new SQLiteStore(path); t.after(() => { old.close(); current.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.throws(() => old.recoverAuthority(), uncertain); assert.equal(old.requiresRecovery, true);
  assert.throws(() => old.getCommit("seed"), uncertain);
  assert.throws(() => old.finishRecovery());
  current.assertAuthority(); current.commit(batch("new-authority", []));
});

test("T16 acknowledgement loss after old close cannot be treated as a proof of closure", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t16-close-unknown-"));
  const store = new SQLiteStore(join(directory, "db.sqlite")); seed(store); store.freezeForRecovery();
  const close = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, "close", function(this: DatabaseSync) { close.call(this); throw new Error("lost close acknowledgement"); });
  assert.throws(() => store.recoverAuthority(), uncertain);
  assert.throws(() => store.getCommit("seed"), uncertain);
  assert.throws(() => store.query("SELECT * FROM runs"), uncertain);
  assert.equal(store.requiresRecovery, true);
  t.mock.restoreAll();
  assert.throws(() => store.recoverAuthority(), uncertain);
  assert.throws(() => store.finishRecovery());
  try { store.close(); } catch { /* The fault deliberately hid the completed close. */ }
  rmSync(directory, { recursive: true, force: true });
});

test("T16 takeover during recovery prevents unfreezing old authority", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t16-post-reopen-")), path = join(directory, "db.sqlite");
  const old = new SQLiteStore(path); seed(old); old.freezeForRecovery(); old.recoverAuthority();
  const current = new SQLiteStore(path); t.after(() => { old.close(); current.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.throws(() => old.finishRecovery(), (error: unknown) => (error as { info?: { code?: string } }).info?.code === "EXECUTION_FENCED");
  assert.equal(old.requiresRecovery, true); assert.throws(() => old.commit(batch("fenced", [])), uncertain);
  current.assertAuthority(); current.commit(batch("winner", []));
});

for (const changed of [false, true]) test(`T16 data-version witness detects ${changed ? "a concurrent commit" : "unchanged committed state"} before the epoch fence`, t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t16-witness-")), path = join(directory, "db.sqlite");
  const store = new SQLiteStore(path); seed(store);
  const other = new SQLiteStore(path, { coordinatorEpoch: store.coordinatorEpoch });
  t.after(() => { store.close(); other.close(); rmSync(directory, { recursive: true, force: true }); });
  const witness = store.armRecoveryWitness();
  if (changed) other.commit(batch("concurrent-change", [write("UPDATE runs SET revision=1 WHERE id=?", ["run-1"])]));
  store.freezeForRecovery(); store.recoverAuthority();
  assert.equal(store.recoveryWitnessUnchanged(witness), !changed);
  assert.equal(store.recoveryWitnessUnchanged(witness + 1), false);
  if (!changed) { store.finishRecovery(); store.assertAuthority(); }
});
