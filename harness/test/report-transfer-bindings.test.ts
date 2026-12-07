import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ReportTransferBindings, SQLiteStore, ValueStore, type ValuePublication } from "../src/persistence/index.js";

const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

test("report transfer binds sealed control and source guards before chunks; replay rechecks under the write lock", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-transfer-binding-")), path = join(directory, "store.sqlite");
  let store = new SQLiteStore(path), values = new ValueStore(store, 200_000);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit({ operationID: "binding-fixture", kind: "fixture", subjectID: "pointer", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)",
      params: ["agent", "pointer", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const controlBytes = Buffer.from('{"source":"original"}');
  const control: ValuePublication = { id: "control", owner: "worker", encoding: "utf8-v1", length: controlBytes.length, digest: hash(controlBytes) };
  values.begin(control); values.append(control.id, control.owner, 0, controlBytes); await values.seal(control.id, control.owner);
  const reportBytes = Buffer.from(JSON.stringify({ kind: "report", value: "x".repeat(70_000) }));
  const report: ValuePublication = { id: "report", owner: "fixed-report-source", encoding: "utf8-v1", length: reportBytes.length, digest: hash(reportBytes) };
  const binding = { id: hash("transfer"), control, report, sourceDigest: hash("source"), workerDigest: hash("worker") };
  const sourceGuard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?",
    params: ["agent", "pointer", 1], expectChanges: 1 };
  let transfers = new ReportTransferBindings(store, values);
  transfers.bind(binding, [sourceGuard]);
  assert.equal(store.query("SELECT state FROM report_transfer_bindings WHERE id=?", [binding.id])[0]!.state, "active");
  assert.equal(values.status(control.id, control.owner).state, "sealed");
  await assert.rejects(values.discard(control.id, control.owner));
  await assert.rejects(values.discard(report.id, report.owner));
  assert.equal(values.status(control.id, control.owner).state, "sealed");
  assert.equal(values.status(report.id, report.owner).state, "staging");
  assert.equal(store.query("SELECT count(*) n FROM value_references")[0]!.n, 0);
  const chunkGuard = transfers.chunkGuard(binding.id, report.id, binding.sourceDigest, binding.workerDigest);
  const first = reportBytes.subarray(0, 65_536);
  values.append(report.id, report.owner, 0, first, [sourceGuard, chunkGuard]);
  const receiptCount = store.query("SELECT count(*) n FROM history WHERE type='value.append'")[0]!.n;
  values.append(report.id, report.owner, 0, first, [sourceGuard, chunkGuard]);
  assert.equal(store.query("SELECT count(*) n FROM history WHERE type='value.append'")[0]!.n, receiptCount);
  store.commit({ operationID: "revoke-source", kind: "fixture.revoke", subjectID: "pointer", request: {}, writes: [
    { sql: "UPDATE version_pointers SET revision=? WHERE kind=? AND id=? AND revision=?", params: [2, "agent", "pointer", 1], expectChanges: 1 }], evidence: null, result: null });
  assert.throws(() => values.append(report.id, report.owner, 0, first, [sourceGuard, chunkGuard]), /guard condition/i);
  assert.throws(() => values.append(report.id, report.owner, 65_536, reportBytes.subarray(65_536), [sourceGuard, chunkGuard]), /condition/i);
  assert.throws(() => transfers.bind(binding, [sourceGuard]), /guard condition/i);
  assert.equal(values.status(report.id, report.owner).written, 65_536);
  store.close(); store = new SQLiteStore(path); values = new ValueStore(store, 200_000); transfers = new ReportTransferBindings(store, values);
  const currentGuard = { ...sourceGuard, params: ["agent", "pointer", 2] };
  transfers.bind(binding, [currentGuard]);
  values.append(report.id, report.owner, 65_536, reportBytes.subarray(65_536), [currentGuard, transfers.chunkGuard(binding.id, report.id, binding.sourceDigest, binding.workerDigest)]);
  await values.seal(report.id, report.owner);
  assert.equal(store.query("SELECT state FROM report_transfer_bindings WHERE id=?", [binding.id])[0]!.state, "active");
  assert.equal(store.query("SELECT count(*) n FROM value_references")[0]!.n, 0);
  const publication = transfers.publicationWrite(binding.id, report.id, binding.sourceDigest, binding.workerDigest);
  assert.throws(() => store.commit({ operationID: "failed-publication", kind: "fixture.publish", subjectID: "action", request: {}, valuePublications: [report],
    writes: [publication, sourceGuard], evidence: null, result: null }), /condition/i);
  assert.equal(values.status(report.id, report.owner).state, "sealed");
  assert.equal(store.query("SELECT state FROM report_transfer_bindings WHERE id=?", [binding.id])[0]!.state, "active");
  store.commit({ operationID: "completed-publication", kind: "fixture.publish", subjectID: "action", request: {}, valuePublications: [report],
    writes: [publication, currentGuard], evidence: null, result: null });
  assert.equal(values.status(report.id, report.owner).state, "published");
  assert.equal(store.query("SELECT state FROM report_transfer_bindings WHERE id=?", [binding.id])[0]!.state, "published");
  transfers.verifyPublished(binding.id, report.id, binding.sourceDigest, binding.workerDigest, [currentGuard]);
  assert.throws(() => transfers.verifyPublished(binding.id, report.id, binding.sourceDigest, hash("wrong-worker"), [currentGuard]), /condition/i);
});

test("guard rollback failure freezes authority instead of acknowledging an uncertain replay", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-transfer-guard-failure-"));
  const store = new SQLiteStore(join(directory, "store.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit({ operationID: "guard-fixture", kind: "fixture", subjectID: "pointer", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)",
      params: ["agent", "pointer", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const execute = DatabaseSync.prototype.exec;
  const override = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "ROLLBACK") throw new Error("injected rollback failure");
    return execute.call(this, sql);
  });
  assert.throws(() => store.checkGuards([{ sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?",
    params: ["agent", "pointer", 1], expectChanges: 1 }]), (error: unknown) => !!error && typeof error === "object" && "info" in error
      && (error.info as { disposition?: string }).disposition === "uncertain");
  assert.equal(store.requiresRecovery, true);
  override.mock.restore();
});
