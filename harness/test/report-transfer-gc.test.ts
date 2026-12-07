import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { ReportTransferBindings, SQLiteStore, ValueStore, type CommitBatch, type ValuePublication } from "../src/persistence/index.js";
import { nodeCredentials } from "./fixtures/node.js";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

test("explicit transfer retirement fences writers and resumes bounded cleanup after restart", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-transfer-gc-")), path = join(directory, "db.sqlite");
  let store = new SQLiteStore(path), values = new ValueStore(store, 200000);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit({ operationID: "guard-seed", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "owner", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const guard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "owner", 1], expectChanges: 1 };
  const controlBytes = Buffer.from("{}"), body = Buffer.from(`{"kind":"report","value":"${"x".repeat(140000)}"}`);
  const control: ValuePublication = { id: "control", owner: "control-owner", encoding: "utf8-v1", length: controlBytes.length, digest: hash(controlBytes) };
  const report: ValuePublication = { id: "report", owner: "report-owner", encoding: "utf8-v1", length: body.length, digest: hash(body) };
  const input = { id: hash("transfer"), control, report, sourceDigest: hash("source"), workerDigest: hash("worker") };
  values.begin(control); values.append(control.id, control.owner, 0, controlBytes); await values.seal(control.id, control.owner);
  let bindings = new ReportTransferBindings(store, values); bindings.bind(input, [guard]);
  const oldGuard = bindings.chunkGuard(input.id, report.id, input.sourceDigest, input.workerDigest);
  for (let offset = 0; offset < body.length; offset += 65536) values.append(report.id, report.owner, offset, body.subarray(offset, offset + 65536), [guard, oldGuard]);
  await values.seal(report.id, report.owner);
  const reserve = control.length + report.length;
  store.close(); store = new SQLiteStore(path); values = new ValueStore(store, 200000); bindings = new ReportTransferBindings(store, values);
  assert.equal(values.verifyReservation(), reserve);
  const source = new DatabaseSync(path, { readOnly: true }), backupPath = join(directory, "backup.sqlite");
  try { await backup(source, backupPath); } finally { source.close(); }
  const restored = new SQLiteStore(backupPath);
  try {
    const restoredValues = new ValueStore(restored, 200000), restoredBindings = new ReportTransferBindings(restored, restoredValues);
    assert.equal(restoredValues.verifyReservation(), reserve);
    assert.equal(restoredBindings.lookup(input.id, input.workerDigest).state, "active");
    assert.equal(restoredValues.status(report.id, report.owner).written, body.length);
  } finally { restored.close(); }
  assert.equal(store.query("SELECT reserved_bytes FROM value_capacity")[0]!.reserved_bytes, reserve);
  assert.throws(() => values.begin({ id: "over-quota", owner: "other", encoding: "utf8-v1", length: 70000, digest: hash("anything") }));
  const originalCommit = store.commit.bind(store); let failed = false;
  const mock = t.mock.method(store, "commit", (batch: CommitBatch) => {
    const result = originalCommit(batch);
    if (!failed && batch.kind === "value.remove_chunk" && batch.subjectID === report.id) { failed = true; throw new Error("simulated crash after chunk commit"); }
    return result;
  });
  const collecting = bindings.discard(input, [guard]);
  assert.throws(() => store.commit({ operationID: "racing-publication", kind: "fixture.publish", subjectID: "action", request: {}, writes: [], valuePublications: [report], evidence: null, result: null }));
  await assert.rejects(collecting, /simulated crash/); assert(failed); mock.mock.restore();
  assert.equal(values.status(report.id, report.owner).state, "deleting");
  assert.throws(() => values.append(report.id, report.owner, 0, body.subarray(0, 65536)));
  assert.throws(() => store.commit({ operationID: "late-publish", kind: "fixture.publish", subjectID: "action", request: {}, writes: [], valuePublications: [report], evidence: null, result: null }));
  store.close(); store = new SQLiteStore(path); values = new ValueStore(store, 200000); bindings = new ReportTransferBindings(store, values);
  store.commit({ operationID: "revoke-original-owner", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "UPDATE version_pointers SET revision=? WHERE kind=? AND id=? AND revision=?", params: [2, "agent", "owner", 1], expectChanges: 1 }], evidence: null, result: null });
  store.close();
  const coordinator = await startCoordinator({ databasePath: path, authentication: new StaticAuthentication(nodeCredentials()) });
  await coordinator.close();
  store = new SQLiteStore(path); values = new ValueStore(store, 200000); bindings = new ReportTransferBindings(store, values);
  assert.equal(store.query("SELECT reserved_bytes FROM value_capacity")[0]!.reserved_bytes, 0);
  assert.equal(store.query("SELECT count(*) n FROM value_chunks")[0]!.n, 0);
  assert.equal(store.query("SELECT count(*) n FROM value_manifests")[0]!.n, 0);
  await bindings.discard(input, [{ ...guard, params: ["agent", "owner", 2] }]);
  assert.equal(store.query("SELECT reserved_bytes FROM value_capacity")[0]!.reserved_bytes, 0);
  assert.equal(await bindings.resumeRetirements(), 0);
});

test("persisted quota accounting fails before coordinator takeover", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-quota-check-")), path = join(directory, "db.sqlite");
  let store = new SQLiteStore(path), values = new ValueStore(store, 1000);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  values.begin({ id: "staged", owner: "owner", encoding: "utf8-v1", length: 100, digest: hash("bytes") });
  assert.equal(values.verifyReservation(), 100);
  store.commit({ operationID: "corrupt-quota", kind: "fixture", subjectID: "quota", request: {}, writes: [
    { sql: "UPDATE value_capacity SET reserved_bytes=? WHERE singleton=?", params: [0, 1], expectChanges: 1 }], evidence: null, result: null });
  const epoch = store.coordinatorEpoch;
  store.close();
  await assert.rejects(startCoordinator({ databasePath: path, authentication: new StaticAuthentication(nodeCredentials()) }),
    (error: unknown) => error instanceof Error && error.message === "Stored value quota accounting is inconsistent");
  const observer = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(observer.prepare("SELECT coordinator_epoch FROM domain WHERE singleton=1").get()!.coordinator_epoch, epoch); }
  finally { observer.close(); }
  store = new SQLiteStore(path); values = new ValueStore(store, 1000);
  assert.throws(() => values.verifyReservation(), /quota accounting is inconsistent/);
});

test("published transfer is retained and cannot be retired", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-transfer-gc-published-")), store = new SQLiteStore(join(directory, "db.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit({ operationID: "guard-seed", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "owner", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const guard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "owner", 1], expectChanges: 1 };
  const bytes = Buffer.from("{}"), control = { id: "control", owner: "control-owner", encoding: "utf8-v1", length: 2, digest: hash(bytes) }, report = { ...control, id: "report", owner: "report-owner" };
  const input = { id: hash("transfer"), control, report, sourceDigest: hash("source"), workerDigest: hash("worker") };
  const values = new ValueStore(store, 1000), bindings = new ReportTransferBindings(store, values);
  values.begin(control); values.append(control.id, control.owner, 0, bytes); await values.seal(control.id, control.owner);
  bindings.bind(input, [guard]); values.append(report.id, report.owner, 0, bytes, [bindings.chunkGuard(input.id, report.id, input.sourceDigest, input.workerDigest)]); await values.seal(report.id, report.owner);
  store.commit({ operationID: "publish", kind: "fixture.publish", subjectID: "action", request: {}, valuePublications: [report], writes: [bindings.publicationWrite(input.id, report.id, input.sourceDigest, input.workerDigest)], evidence: null, result: null });
  await assert.rejects(bindings.discard(input, [guard]));
  assert.equal(values.status(report.id, report.owner).state, "published");
  assert.equal(store.query("SELECT reserved_bytes FROM value_capacity")[0]!.reserved_bytes, 4);
});

test("new coordinator fences an old transfer writer before exclusive retirement", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-transfer-gc-epoch-")), path = join(directory, "db.sqlite"), old = new SQLiteStore(path);
  let current: SQLiteStore | undefined;
  t.after(() => { old.close(); current?.close(); rmSync(directory, { recursive: true, force: true }); });
  old.commit({ operationID: "guard-seed", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "owner", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const guard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "owner", 1], expectChanges: 1 };
  const bytes = Buffer.from("{}"), control = { id: "control", owner: "control-owner", encoding: "utf8-v1", length: 2, digest: hash(bytes) }, report = { ...control, id: "report", owner: "report-owner" };
  const input = { id: hash("transfer"), control, report, sourceDigest: hash("source"), workerDigest: hash("worker") };
  const originalValues = new ValueStore(old, 1000), originalBindings = new ReportTransferBindings(old, originalValues);
  originalValues.begin(control); originalValues.append(control.id, control.owner, 0, bytes); await originalValues.seal(control.id, control.owner);
  originalBindings.bind(input, [guard]);
  current = new SQLiteStore(path);
  const currentValues = new ValueStore(current, 1000), currentBindings = new ReportTransferBindings(current, currentValues);
  assert.throws(() => originalValues.append(report.id, report.owner, 0, bytes, [guard, originalBindings.chunkGuard(input.id, report.id, input.sourceDigest, input.workerDigest)]));
  await currentBindings.discard(input, [guard]);
  assert.throws(() => originalValues.append(report.id, report.owner, 0, bytes));
  assert.equal(currentValues.verifyReservation(), 0);
});
