import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canonicalJson } from "../src/contract/index.js";
import { createRunService } from "../src/execution/run.js";
import { SQLiteStore, ValueStore, type CommitBatch, type ValuePublication } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { eventually } from "./fixtures/node.js";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const metadata = (id: string, data: Uint8Array, owner = "domain:alice"): ValuePublication =>
  ({ id, owner, encoding: "utf8-v1", length: data.length, digest: digest(data) });
const code = (error: unknown, expected: string) => !!error && typeof error === "object" && "info" in error
  && (error.info as { code?: string }).code === expected;
const business = (operationID: string, value: ValuePublication, expectedRevision = 1): CommitBatch => ({ operationID,
  kind: "test.value_business", subjectID: "pointer", request: { valueID: value.id, expectedRevision }, valuePublications: [value],
  writes: [{ sql: "UPDATE version_pointers SET revision=? WHERE kind=? AND id=? AND revision=?", params: [expectedRevision + 1, "agent", "pointer", expectedRevision], expectChanges: 1 }], evidence: null, result: { valueID: value.id } });
const makeDir = () => mkdtempSync(join(tmpdir(), "harness-values-"));

test("chunked values retain exact bytes and semantic identity across restart", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = Buffer.from(JSON.stringify({ value: "界".repeat(50_000) })), value = metadata("report-1", input);
  let store = new SQLiteStore(path), values = new ValueStore(store, input.length * 2);
  values.begin(value);
  values.append(value.id, value.owner, 0, input.subarray(0, 65_536));
  assert.throws(() => values.append(value.id, value.owner, 0, Buffer.alloc(65_536)), e => code(e, "REQUEST_CONFLICT"));
  assert.equal(values.append(value.id, value.owner, 0, input.subarray(0, 65_536)).written, 65_536);
  assert.throws(() => values.status(value.id, "domain:bob"), e => code(e, "FORBIDDEN"));
  const oldEpoch = store.coordinatorEpoch; store.close();
  store = new SQLiteStore(path); values = new ValueStore(store, input.length * 2);
  assert.equal(store.coordinatorEpoch, oldEpoch + 1);
  for (let offset = 65_536; offset < input.length; offset += 65_536) values.append(value.id, value.owner, offset, input.subarray(offset, offset + 65_536));
  assert.deepEqual(await values.seal(value.id, value.owner), value);
  const parts: Buffer[] = []; for await (const part of values.read(value.id, value.owner)) parts.push(Buffer.from(part));
  assert.deepEqual(Buffer.concat(parts), input);
  assert.equal(store.query("SELECT max(length(payload_blob)) AS n FROM value_chunks")[0]!.n, 65_536);
  const chunkEvents = store.query("SELECT request_json FROM history WHERE type='value.append'");
  assert.equal(chunkEvents.length, 3);
  assert.ok(chunkEvents.every(row => (row.request_json as string).length < 500), "history must not duplicate chunk contents");
  store.close();
});

test("publication, business CAS and retained references are one transaction", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SQLiteStore(path), values = new ValueStore(store, 128);
  const insert: CommitBatch = { operationID: "pointer.setup", kind: "test.setup", subjectID: "pointer", request: {},
    writes: [{ sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "pointer", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null };
  store.commit(insert);
  const bytes = Buffer.from('"hello"'), value = metadata("report-2", bytes); values.begin(value); values.append(value.id, value.owner, 0, bytes);
  assert.throws(() => store.commit(business("publish-before-seal", value)), e => code(e, "REVISION_CONFLICT"));
  assert.equal(store.query("SELECT revision FROM version_pointers WHERE kind='agent' AND id='pointer'")[0]!.revision, 1);
  assert.equal(store.query("SELECT count(*) AS n FROM value_references")[0]!.n, 0);
  await values.seal(value.id, value.owner);
  assert.throws(() => store.commit(business("publish-fail-cas", value, 3)), e => code(e, "REVISION_CONFLICT"));
  assert.equal(values.status(value.id, value.owner).state, "sealed");
  const receipt = store.commit(business("publish-original", value));
  assert.deepEqual(store.commit(business("publish-original", value)), receipt);
  assert.throws(() => store.commit({ ...business("publish-original", value), valuePublications: [{ ...value, digest: "0".repeat(64) }] }), e => code(e, "REQUEST_CONFLICT"));
  assert.equal(values.status(value.id, value.owner).state, "published");
  assert.equal(store.query("SELECT count(*) AS n FROM value_references WHERE value_id=?", [value.id])[0]!.n, 1);
  await assert.rejects(values.discard(value.id, value.owner), e => code(e, "STATE_CONFLICT"));
  store.close();
});

test("frozen recovery reads only published value evidence after fencing and stops on takeover", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SQLiteStore(path), bytes = Buffer.from(JSON.stringify("x".repeat(100_000))), value = metadata("recovery-evidence", bytes);
  const values = new ValueStore(store, bytes.length * 2);
  values.begin(value);
  for (let offset = 0; offset < bytes.length; offset += 65_536) values.append(value.id, value.owner, offset, bytes.subarray(offset, offset + 65_536));
  await values.seal(value.id, value.owner);
  await assert.rejects(async () => { for await (const _ of values.readForEvidence(value.id, value.owner)) { /* sealed is not a business receipt */ } });
  store.commit({ operationID: "evidence.publish", kind: "test.value_business", subjectID: "subject", request: { valueID: value.id },
    valuePublications: [value], writes: [], evidence: null, result: null });
  store.freezeForRecovery();
  await assert.rejects(async () => { for await (const _ of values.readForEvidence(value.id, value.owner)) { /* old connection cannot prove recovery */ } });
  const { newEpoch } = store.recoverAuthority(); assert.equal(store.coordinatorEpoch, newEpoch);
  await assert.rejects(async () => { for await (const _ of values.read(value.id, value.owner)) { /* ordinary reads stay frozen */ } });
  const chunks: Buffer[] = []; for await (const part of values.readForEvidence(value.id, value.owner)) chunks.push(Buffer.from(part));
  assert.deepEqual(Buffer.concat(chunks), bytes);
  const inFlight = values.readForEvidence(value.id, value.owner); assert.equal((await inFlight.next()).done, false);
  const successor = new SQLiteStore(path);
  try { await assert.rejects(inFlight.next(), e => code(e, "EXECUTION_FENCED")); }
  finally { successor.close(); store.close(); }
});

test("quota, corrupt fragments and UTF-8 failures never publish", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SQLiteStore(path), values = new ValueStore(store, 6);
  const one = Buffer.from('"abc"'), value = metadata("first", one); values.begin(value);
  assert.throws(() => values.begin(metadata("other", Buffer.from('"x"'))), e => code(e, "LIMIT_EXCEEDED"));
  values.append(value.id, value.owner, 0, one);
  const db = new DatabaseSync(path); db.exec("DROP TRIGGER value_chunk_no_update");
  db.prepare("UPDATE value_chunks SET payload_blob=? WHERE value_id=?").run(Buffer.from('"abd"'), value.id); db.close();
  await assert.rejects(values.seal(value.id, value.owner), e => code(e, "INVALID_ARGUMENT"));
  assert.equal(values.status(value.id, value.owner).state, "staging");
  await values.discard(value.id, value.owner);
  assert.equal(store.query("SELECT reserved_bytes FROM value_capacity WHERE singleton=1")[0]!.reserved_bytes, 0);
  const malformed = Uint8Array.from([0xc3, 0x28]), invalid = metadata("invalid-utf8", malformed);
  values.begin(invalid); values.append(invalid.id, invalid.owner, 0, malformed);
  await assert.rejects(values.seal(invalid.id, invalid.owner), e => code(e, "INVALID_ARGUMENT"));
  store.close();
});

test("a newer coordinator fences prior writers and a collecting value cannot publish", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const oldStore = new SQLiteStore(path), oldValues = new ValueStore(oldStore, 128);
  const input = Buffer.from('"fenced"'), value = metadata("fenced", input); oldValues.begin(value);
  const newStore = new SQLiteStore(path), values = new ValueStore(newStore, 128);
  assert.throws(() => oldValues.append(value.id, value.owner, 0, input), e => code(e, "EXECUTION_FENCED"));
  values.append(value.id, value.owner, 0, input); await values.seal(value.id, value.owner);
  await values.discard(value.id, value.owner);
  assert.throws(() => newStore.commit(business("after-discard", value)), e => code(e, "REVISION_CONFLICT"));
  assert.equal(newStore.query("SELECT count(*) AS n FROM value_references")[0]!.n, 0);
  oldStore.close(); newStore.close();
});

test("lost append acknowledgement freezes old authority and preserves the original bytes and identity", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let store = new SQLiteStore(path), values = new ValueStore(store, 128);
  const input = Buffer.from('"original report"'), value = metadata("uncertain-append", input); values.begin(value);
  const exec = DatabaseSync.prototype.exec;
  let injected = false;
  const override = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && !injected) { injected = true; exec.call(this, sql); throw new Error("lost commit acknowledgement"); }
    return exec.call(this, sql);
  });
  assert.throws(() => values.append(value.id, value.owner, 0, input), e => code(e, "INTERNAL_ERROR")
    && (e as { info: { disposition: string } }).info.disposition === "uncertain");
  override.mock.restore();
  assert.equal(store.requiresRecovery, true);
  assert.equal(store.unresolvedCommit?.operationID, `value.append:${value.id}:0`);
  assert.throws(() => values.status(value.id, value.owner), e => code(e, "INTERNAL_ERROR"));
  const originalEpoch = store.coordinatorEpoch; store.close();
  store = new SQLiteStore(path); values = new ValueStore(store, 128);
  assert.equal(store.coordinatorEpoch, originalEpoch + 1);
  assert.equal(values.append(value.id, value.owner, 0, input).written, input.length);
  assert.throws(() => values.append(value.id, value.owner, 0, Buffer.from('"different data"')), e => code(e, "REQUEST_CONFLICT"));
  assert.equal(store.query("SELECT count(*) AS n FROM value_chunks WHERE value_id=?", [value.id])[0]!.n, 1);
  assert.equal(store.query("SELECT count(*) AS n FROM history WHERE operation_id=?", [`value.append:${value.id}:0`])[0]!.n, 1);
  await values.seal(value.id, value.owner); store.close();
});

test("lost publication acknowledgement recovers one business commit without changing value identity", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let store = new SQLiteStore(path), values = new ValueStore(store, 128);
  store.commit({ operationID: "pointer.setup", kind: "test.setup", subjectID: "pointer", request: {},
    writes: [{ sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "pointer", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const bytes = Buffer.from('"recover"'), value = metadata("uncertain-publication", bytes); values.begin(value); values.append(value.id, value.owner, 0, bytes); await values.seal(value.id, value.owner);
  const original = business("original-publication", value), exec = DatabaseSync.prototype.exec;
  let injected = false;
  const override = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && !injected) { injected = true; exec.call(this, sql); throw new Error("lost commit acknowledgement"); }
    return exec.call(this, sql);
  });
  assert.throws(() => store.commit(original), e => code(e, "INTERNAL_ERROR") && (e as { info: { disposition: string } }).info.disposition === "uncertain");
  override.mock.restore();
  assert.equal(store.unresolvedCommit?.operationID, original.operationID);
  const originalEpoch = store.coordinatorEpoch; store.close();
  store = new SQLiteStore(path); values = new ValueStore(store, 128);
  assert.equal(store.coordinatorEpoch, originalEpoch + 1);
  assert.deepEqual(store.commit(original).result, { valueID: value.id });
  assert.equal(values.status(value.id, value.owner).state, "published");
  assert.equal(store.query("SELECT revision FROM version_pointers WHERE kind='agent' AND id='pointer'")[0]!.revision, 2);
  assert.equal(store.query("SELECT count(*) AS n FROM value_references WHERE value_id=?", [value.id])[0]!.n, 1);
  assert.equal(store.query("SELECT count(*) AS n FROM history WHERE operation_id=?", [original.operationID])[0]!.n, 1);
  store.close();
});

test("sealing and collection race without publishing a partial value", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SQLiteStore(path), values = new ValueStore(store, 128);
  const bytes = Buffer.from('"race"'), value = metadata("race", bytes); values.begin(value); values.append(value.id, value.owner, 0, bytes);
  // seal reads a chunk and yields before checking its manifest again. Collection
  // wins the state CAS while that validation is in progress.
  const sealing = values.seal(value.id, value.owner), collecting = values.discard(value.id, value.owner);
  await assert.rejects(sealing, e => code(e, "REVISION_CONFLICT") || code(e, "FORBIDDEN"));
  await collecting;
  assert.equal(store.query("SELECT count(*) AS n FROM value_manifests WHERE id=?", [value.id])[0]!.n, 0);
  assert.equal(store.query("SELECT count(*) AS n FROM value_references WHERE value_id=?", [value.id])[0]!.n, 0);
  assert.equal(store.query("SELECT reserved_bytes FROM value_capacity WHERE singleton=1")[0]!.reserved_bytes, 0);
  store.close();
});

test("T16 unknown publication stays frozen when its original receipt binds different content", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"), clock = new ManualClock(1_000);
  const store = new SQLiteStore(path, { clock }), values = new ValueStore(store, 128);
  const runs = createRunService(store, { clock, pollMs: 1, prepareTimeoutMs: 1_000, retryAfterMs: 1,
    maxFrameBytes: 1_000_000, maxValueBytes: 100_000, maxResponseBytes: 4_194_304, authorizePrincipal() {}, authorizeWorker() {} });
  t.after(() => { runs.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.commit({ operationID: "pointer.setup", kind: "test.setup", subjectID: "pointer", request: {},
    writes: [{ sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)", params: ["agent", "pointer", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const bytes = Buffer.from('"first"'), first = metadata("first-value", bytes), second = metadata("other-value", bytes);
  for (const value of [first, second]) { values.begin(value); values.append(value.id, value.owner, 0, bytes); await values.seal(value.id, value.owner); }
  runs.start();
  const original = business("original-operation", first), exec = DatabaseSync.prototype.exec;
  let injected = false;
  const override = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && !injected) { injected = true; exec.call(this, sql); throw new Error("lost original commit acknowledgement"); }
    return exec.call(this, sql);
  });
  assert.throws(() => store.commit(original), e => code(e, "INTERNAL_ERROR") && (e as { info: { disposition: string } }).info.disposition === "uncertain");
  override.mock.restore();
  assert.equal(store.unresolvedCommit?.operationID, original.operationID);
  const altered = { ...original, valuePublications: [second] };
  const wrongHash = createHash("sha256").update(canonicalJson({ kind: altered.kind, subjectID: altered.subjectID,
    request: altered.request, valuePublications: altered.valuePublications! })).digest("hex");
  const corruptor = new DatabaseSync(path);
  corruptor.exec("DROP TRIGGER history_no_update");
  corruptor.prepare("UPDATE history SET request_hash=? WHERE operation_id=?").run(wrongHash, original.operationID);
  corruptor.exec("CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END");
  corruptor.close();
  const oldEpoch = store.coordinatorEpoch;
  await eventually(() => store.coordinatorEpoch === oldEpoch + 1, "original connection is closed and fenced before recovery");
  assert.equal(store.requiresRecovery, true, "different publication must not unfreeze original operation");
  assert.equal(store.matchesCommitEvidence(original), false);
  assert.equal(store.query("SELECT value_id FROM value_references WHERE operation_id=?", [original.operationID])[0]!.value_id, first.id);
  assert.throws(() => store.commit(original), e => code(e, "INTERNAL_ERROR"));
});

test("interrupted collection resumes from durable chunks and releases quota once", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  let store = new SQLiteStore(path), values = new ValueStore(store, 200_000);
  const bytes = Buffer.from(JSON.stringify("a".repeat(70_000))), value = metadata("collect-resume", bytes);
  values.begin(value); values.append(value.id, value.owner, 0, bytes.subarray(0, 65_536)); values.append(value.id, value.owner, 65_536, bytes.subarray(65_536));
  await values.seal(value.id, value.owner);
  const commit = store.commit.bind(store), exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false;
  const commitOverride = t.mock.method(store, "commit", (batch: CommitBatch) => {
    armed = batch.kind === "value.remove_chunk" && !injected;
    try { return commit(batch); } finally { armed = false; }
  });
  const execOverride = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { injected = true; exec.call(this, sql); throw new Error("lost collection acknowledgement"); }
    return exec.call(this, sql);
  });
  await assert.rejects(values.discard(value.id, value.owner), e => code(e, "INTERNAL_ERROR")
    && (e as { info: { disposition: string } }).info.disposition === "uncertain");
  commitOverride.mock.restore(); execOverride.mock.restore();
  assert.equal(store.requiresRecovery, true); store.close();
  store = new SQLiteStore(path); values = new ValueStore(store, 200_000);
  assert.equal(values.status(value.id, value.owner).state, "deleting");
  assert.equal(store.query("SELECT count(*) AS n FROM value_chunks WHERE value_id=?", [value.id])[0]!.n, 1);
  await values.discard(value.id, value.owner);
  assert.equal(store.query("SELECT count(*) AS n FROM value_manifests WHERE id=?", [value.id])[0]!.n, 0);
  assert.equal(store.query("SELECT reserved_bytes FROM value_capacity WHERE singleton=1")[0]!.reserved_bytes, 0);
  store.close();
});

test("in-flight verification cannot inherit a recovered coordinator epoch", async t => {
  const dir = makeDir(), path = join(dir, "store.sqlite"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SQLiteStore(path), values = new ValueStore(store, 128);
  const bytes = Buffer.from('"epoch"'), value = metadata("epoch-seal", bytes); values.begin(value); values.append(value.id, value.owner, 0, bytes);
  const oldEpoch = store.coordinatorEpoch, original = values.seal(value.id, value.owner);
  store.freezeForRecovery();
  const reopened = store.recoverAuthority(); store.finishRecovery();
  assert.equal(reopened.oldEpoch, oldEpoch); assert.equal(reopened.newEpoch, oldEpoch + 1);
  await assert.rejects(original, e => code(e, "EXECUTION_FENCED"));
  assert.equal(values.status(value.id, value.owner).state, "staging");
  assert.deepEqual(await values.seal(value.id, value.owner), value);
  store.close();
});
