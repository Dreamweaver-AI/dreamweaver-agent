import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore, ValueStore, ReportTransferBindings, type CommitBatch } from "../src/persistence/index.js";
import { nodeCredentials } from "./fixtures/node.js";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("unbound candidates are only inventory; explicitly authorized CAS fences writes and restarts cleanup", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-unbound-gc-")), path = join(directory, "db.sqlite");
  let store = new SQLiteStore(path), values = new ValueStore(store, 200000);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit({ operationID: "authority", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "owner", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const guard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "owner", 1], expectChanges: 1 };
  const body = Buffer.from(`"${"x".repeat(130000)}"`);
  const value = { id: "unbound", owner: "original-owner", encoding: "utf8-v1", length: body.length, digest: hash(body) };
  values.begin(value);
  const stale = values.unboundCandidates()[0]!;
  await assert.rejects(values.retireUnbound(stale, []));
  values.append(value.id, value.owner, 0, body.subarray(0, 65536));
  await assert.rejects(values.retireUnbound(stale, [guard]));
  values.append(value.id, value.owner, 65536, body.subarray(65536));
  const candidate = values.unboundCandidates()[0]!;
  const original = store.commit.bind(store); let injected = false;
  const mock = t.mock.method(store, "commit", (batch: CommitBatch) => {
    const result = original(batch);
    if (!injected && batch.kind === "value.remove_chunk") { injected = true; throw new Error("simulated stop after durable chunk removal"); }
    return result;
  });
  const retiring = values.retireUnbound(candidate, [guard]);
  assert.throws(() => values.append(value.id, value.owner, 0, body.subarray(0, 65536)));
  await assert.rejects(retiring, /simulated stop/); mock.mock.restore();
  assert.equal(values.status(value.id, value.owner).state, "deleting");
  assert.equal(values.verifyReservation(), body.length);
  store.close();
  const coordinator = await startCoordinator({ databasePath: path, authentication: new StaticAuthentication(nodeCredentials()) });
  await coordinator.close();
  store = new SQLiteStore(path); values = new ValueStore(store, 200000);
  assert.equal(values.verifyReservation(), 0);
  assert.equal(store.query("SELECT count(*) n FROM value_manifests")[0]!.n, 0);
  await values.retireUnbound(candidate, [guard]);
  assert.equal(values.verifyReservation(), 0);
});

test("binding and publication win against stale unbound candidates", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-unbound-binding-")), store = new SQLiteStore(join(directory, "db.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit({ operationID: "authority", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "owner", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const guard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "owner", 1], expectChanges: 1 };
  const bytes = Buffer.from("{}"), control = { id: "control", owner: "control-owner", encoding: "utf8-v1", length: 2, digest: hash(bytes) }, report = { ...control, id: "report", owner: "report-owner" };
  const values = new ValueStore(store, 1000), bindings = new ReportTransferBindings(store, values);
  values.begin(control); values.append(control.id, control.owner, 0, bytes); await values.seal(control.id, control.owner);
  const staleControl = values.unboundCandidates()[0]!;
  const binding = { id: hash(Buffer.from("transfer")), control, report, sourceDigest: hash(Buffer.from("source")), workerDigest: hash(Buffer.from("worker")) };
  bindings.bind(binding, [guard]);
  assert.equal(values.unboundCandidates().length, 0);
  await assert.rejects(values.retireUnbound(staleControl, [guard]));
  assert.equal(values.status(control.id, control.owner).state, "sealed");
  values.append(report.id, report.owner, 0, bytes, [bindings.chunkGuard(binding.id, report.id, binding.sourceDigest, binding.workerDigest)]); await values.seal(report.id, report.owner);
  store.commit({ operationID: "published", kind: "fixture.publish", subjectID: "action", request: {}, writes: [bindings.publicationWrite(binding.id, report.id, binding.sourceDigest, binding.workerDigest)], valuePublications: [report], evidence: null, result: null });
  await assert.rejects(values.retireUnbound(staleControl, [guard]));
  assert.equal(values.status(report.id, report.owner).state, "published");
});

test("retirement winning the write lock prevents subsequent transfer binding", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-unbound-exclusive-")), store = new SQLiteStore(join(directory, "db.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit({ operationID: "authority", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "owner", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const guard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "owner", 1], expectChanges: 1 };
  const bytes = Buffer.from("{}"), control = { id: "control", owner: "control-owner", encoding: "utf8-v1", length: 2, digest: hash(bytes) }, report = { ...control, id: "report", owner: "report-owner" };
  const values = new ValueStore(store, 1000), bindings = new ReportTransferBindings(store, values);
  values.begin(control); values.append(control.id, control.owner, 0, bytes); await values.seal(control.id, control.owner);
  const retiring = values.retireUnbound(values.unboundCandidates()[0]!, [guard]);
  assert.throws(() => bindings.bind({ id: hash(Buffer.from("transfer")), control, report, sourceDigest: hash(Buffer.from("source")), workerDigest: hash(Buffer.from("worker")) }, [guard]));
  await retiring; assert.equal(values.verifyReservation(), 0);
});

test("a manifest without its original begin receipt cannot be inventoried or retired", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-unbound-origin-")), store = new SQLiteStore(join(directory, "db.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const digest = hash(Buffer.from("{}"));
  store.commit({ operationID: "foreign-manifest", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "owner", "1", 1, { json: null }, 1], expectChanges: 1 },
    { sql: "UPDATE value_capacity SET reserved_bytes=? WHERE singleton=? AND reserved_bytes=?", params: [2, 1, 0], expectChanges: 1 },
    { sql: "INSERT INTO value_manifests(id,owner,encoding,total_bytes,digest,written_bytes,revision,state,created_epoch) VALUES(?,?,?,?,?,?,?,?,?)", params: ["unknown", "owner", "utf8-v1", 2, digest, 0, 0, "staging", store.coordinatorEpoch], expectChanges: 1 },
  ], evidence: null, result: null });
  const values = new ValueStore(store, 1000);
  assert.deepEqual(values.unboundCandidates(), []);
  const candidate = { id: "unknown", owner: "owner", encoding: "utf8-v1", length: 2, digest, written: 0, revision: 0, state: "staging" as const };
  const guard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "owner", 1], expectChanges: 1 };
  await assert.rejects(values.retireUnbound(candidate, [guard]), /origin receipt/);
  assert.equal(values.status("unknown", "owner").state, "staging");
  assert.equal(values.verifyReservation(), 2);
});

for (const boundary of ["before", "after"] as const) test(`unbound retirement crash ${boundary} its atomic authorization never guesses completion`, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-unbound-receipt-")), path = join(directory, "db.sqlite");
  let store = new SQLiteStore(path), values = new ValueStore(store, 1000);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit({ operationID: "authority", kind: "fixture", subjectID: "owner", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "owner", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const guard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "owner", 1], expectChanges: 1 };
  const bytes = Buffer.from("{}"), value = { id: "value", owner: "owner", encoding: "utf8-v1", length: 2, digest: hash(bytes) };
  values.begin(value); values.append(value.id, value.owner, 0, bytes);
  const candidate = values.unboundCandidates()[0]!, commit = store.commit.bind(store);
  const mock = t.mock.method(store, "commit", (batch: CommitBatch) => {
    if (batch.kind !== "value.unbound_retired") return commit(batch);
    if (boundary === "after") commit(batch);
    throw new Error("process stopped at commit boundary");
  });
  await assert.rejects(values.retireUnbound(candidate, [guard]), /commit boundary/); mock.mock.restore();
  store.close();
  const coordinator = await startCoordinator({ databasePath: path, authentication: new StaticAuthentication(nodeCredentials()) }); await coordinator.close();
  store = new SQLiteStore(path); values = new ValueStore(store, 1000);
  if (boundary === "before") {
    assert.equal(values.status(value.id, value.owner).state, "staging");
    assert.equal(values.verifyReservation(), 2);
    assert.equal(values.unboundCandidates().length, 1);
  } else {
    assert.equal(store.query("SELECT count(*) n FROM value_manifests")[0]!.n, 0);
    assert.equal(values.verifyReservation(), 0);
  }
});
