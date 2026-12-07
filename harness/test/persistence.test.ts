import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canonicalJson, HarnessError } from "../src/contract/index.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { migrate, schemaVersion } from "../src/persistence/migrations.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { atomicWrites, batch, seed, snapshot, write } from "./fixtures/storage.js";

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "harness-p0-"));
  const path = join(dir, "coordinator.sqlite");
  const store = new SQLiteStore(path);
  const connections: { close(): void }[] = [store];
  t.after(() => { connections.reverse().forEach(db => db.close()); rmSync(dir, { recursive: true, force: true }); });
  return { path, store, track<T extends { close(): void }>(db: T): T { connections.push(db); return db; } };
}
function error(code: string, disposition = "rejected") {
  return (value: unknown) => value instanceof HarnessError && value.info.code === code && value.info.disposition === disposition;
}

test("commit batch and unresolved copy do not join independent JSON cells", t => {
  const { store } = fixture(t);
  seed(store);
  const release = setWholeJsonLimitForTest(65_536); t.after(release);
  const value = "x".repeat(24_000);
  const input = batch("separate-cells", [
    write("UPDATE runs SET snapshot_json=? WHERE id=?", [{ json: { value } }, "run-1"]),
    write("UPDATE runs SET core_json=? WHERE id=?", [{ json: { value } }, "run-1"]),
    write("INSERT INTO work_items(id,kind,subject_id,stage,available_at,payload_json) VALUES(?,?,?,?,?,?)", ["separate", "advance", "run-1", "ready", 1, { json: { value } }]),
  ]);
  assert.throws(() => canonicalJson(input), /Whole JSON encoding exceeds/);
  const proof = store.commit(input);
  assert.deepEqual(store.commit(input), proof);
  assert.equal(JSON.parse(store.query("SELECT snapshot_json FROM runs WHERE id='run-1'")[0]!.snapshot_json as string).value, value);

  const original = DatabaseSync.prototype.exec;
  let armed = true;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    original.call(this, sql);
    if (sql === "COMMIT" && armed) { armed = false; throw new Error("lost response"); }
  });
  const uncertain = { ...input, operationID: "separate-cells-unknown", request: { key: "unknown" }, writes: input.writes.slice(0, 2).concat(input.writes[0]!) };
  assert.throws(() => store.commit(uncertain), error("INTERNAL_ERROR", "uncertain"));
  const pending = store.unresolvedCommit!;
  assert.deepEqual(pending, uncertain);
  pending.writes.length = 0;
  assert.equal(store.unresolvedCommit!.writes.length, 3, "callers cannot mutate the sealed batch");
  store.recoverAuthority();
  assert(store.getCommit(uncertain.operationID));
  store.finishRecovery();
  assert.equal(store.query("SELECT count(*) n FROM history WHERE operation_id=?", [uncertain.operationID])[0]!.n, 1);
});

test("empty file initialization pins WAL/FULL/foreign keys and stable domain identity", t => {
  const { path, store, track } = fixture(t);
  const id = store.domainID;
  const db = track(new DatabaseSync(path));
  assert.equal(db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA synchronous").get()!.synchronous, 2);
  assert.equal(db.prepare("PRAGMA foreign_keys").get()!.foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, schemaVersion);
  assert.equal(store.query("SELECT * FROM schema_migrations").length, schemaVersion);
  store.close();
  const reopened = new SQLiteStore(path);
  assert.equal(reopened.domainID, id);
  reopened.close();
  const other = new SQLiteStore(join(join(path, ".."), "new-domain.sqlite"));
  assert.notEqual(other.domainID, id);
  other.close();
});

test("formal v1 database upgrades with original state and migration checksums intact", t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "v1.sqlite");
  const db = new DatabaseSync(path);
  migrate(db, 1);
  db.prepare("INSERT INTO runs(id,principal_id,snapshot_json) VALUES ('old','alice','null')").run();
  const old = db.prepare("SELECT * FROM domain").get();
  db.close();
  const store = new SQLiteStore(path);
  assert.equal(store.domainID, old!.domain_id);
  assert.equal(store.coordinatorEpoch, 1);
  assert.equal(store.query("SELECT * FROM runs WHERE id='old'").length, 1);
  assert.equal(store.query("SELECT * FROM frame_candidates").length, 0);
  assert.equal(store.query("SELECT * FROM schema_migrations").length, schemaVersion);
  store.close();
});

test("T05 v7 upgrade preserves pending commands and uses a covering index for bounded submit scans", t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-submit-queue-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "v7.sqlite");
  const legacy = new DatabaseSync(path);
  migrate(legacy, 7);
  legacy.prepare("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run("alice", "pending", "submit", '{"input":"saved","limits":{"maxFrames":7}}', "original-fingerprint", "pending", 1_000, 1_000);
  const migrations = legacy.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  const pending = legacy.prepare("SELECT * FROM commands").all();
  legacy.close();
  const store = new SQLiteStore(path);
  const inspection = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(store.query("SELECT * FROM schema_migrations WHERE version<=7 ORDER BY version"), migrations);
    assert.deepEqual(store.query("SELECT * FROM commands"), pending);
    for (const after of [false, true]) {
      const plan = inspection.prepare(`EXPLAIN QUERY PLAN SELECT created_at,principal_id,request_key FROM commands WHERE operation=? AND status=?${after ? " AND (created_at,principal_id,request_key)>(?,?,?)" : ""} ORDER BY created_at,principal_id,request_key LIMIT ?`)
        .all("submit", "pending", ...(after ? [1_000, "alice", "pending"] : []), 16);
      assert.match(plan.map(row => row.detail).join(" "), /COVERING INDEX commands_submit_queue/);
      assert.doesNotMatch(plan.map(row => row.detail).join(" "), /TEMP B-TREE/);
    }
  } finally { inspection.close(); store.close(); }
});

test("T03 v4 upgrade preserves published migrations and records without fabricating action views", t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-t03-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "v4.sqlite");
  const legacy = new DatabaseSync(path);
  migrate(legacy, 4);
  const migrations = legacy.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  const domainID = legacy.prepare("SELECT domain_id FROM domain").get()!.domain_id;
  legacy.prepare("INSERT INTO runs(id,principal_id,snapshot_json) VALUES ('legacy-run','alice','null')").run();
  legacy.prepare("INSERT INTO actions(id,run_id,action_key,request_json) VALUES ('legacy-action','legacy-run','echo','null')").run();
  legacy.close();
  const store = new SQLiteStore(path);
  try {
    assert.equal(store.domainID, domainID);
    assert.deepEqual(store.query("SELECT * FROM schema_migrations WHERE version<=4 ORDER BY version"), migrations);
    assert.equal(store.query("SELECT * FROM schema_migrations WHERE version=5").length, 1);
    assert.equal(store.query("SELECT snapshot_json FROM actions WHERE id='legacy-action'")[0]!.snapshot_json, null);
    assert.equal(store.query("SELECT * FROM version_pointers").length, 0);
  } finally { store.close(); }
});

test("submit preparation migration retains existing records and fixes its owner, round and limits", t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-submit-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, "v6.sqlite"), { enableForeignKeyConstraints: true });
  migrate(db, 6);
  const oldMigrations = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  db.prepare("INSERT INTO commands VALUES (?,?,?,?,?,?,?,?,?,?)").run("alice", "key", "submit", "{}", "hash", "pending", null, null, 1, 1);
  db.prepare("INSERT INTO prepare_rounds VALUES (?,?,?,?,?,?,?,?,?,?)").run("round", "command", "owner", "alice", "submit", 1, 100, 1, 101, "pending");
  migrate(db);
  assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE version<=6 ORDER BY version").all(), oldMigrations);
  db.prepare("INSERT INTO submit_preparations(principal_id,request_key,round_id,candidate_json,pointer_revision,limits_json) VALUES (?,?,?,?,?,?)").run("alice", "key", "round", '{"id":"a","version":"1"}', 1, "{}");
  db.prepare("UPDATE submit_preparations SET candidate_json=?,pointer_revision=? WHERE principal_id=? AND request_key=?").run('{"id":"a","version":"2"}', 2, "alice", "key");
  assert.throws(() => db.prepare("UPDATE submit_preparations SET limits_json='null'").run(), /immutable/);
  assert.throws(() => db.prepare("UPDATE submit_preparations SET response_budget=100").run(), /immutable/);
  assert.throws(() => db.prepare("DELETE FROM submit_preparations").run(), /retain/);
  assert.throws(() => db.prepare("INSERT INTO submit_preparations(principal_id,request_key,round_id,candidate_json,pointer_revision,limits_json) VALUES (?,?,?,?,?,?)").run("other", "key", "round", null, null, "{}"));
  db.close();
});

test("absence conditions and mutations share the write lock, and receipt replay skips current conditions", t => {
  const { store } = fixture(t);
  const absent = [{ table: "version_pointers" as const, kind: "agent" as const, id: "agent" }];
  const accepted = { ...batch("absent-pointer", [write("INSERT INTO version_pointers (kind,id,version,revision,evidence_json,updated_at) VALUES (?,?,?,?,?,?)",
    ["agent", "agent", "v1", 1, { json: "fixture" }, 1])]), absent };
  const proof = store.commit(accepted);
  assert.deepEqual(store.commit(accepted), proof);
  assert.throws(() => store.commit({ ...accepted, operationID: "changed-pointer", request: { different: true } }), error("REVISION_CONFLICT"));
  assert.equal(store.getCommit("changed-pointer"), null);
  store.commit(batch("catalog", [write("INSERT INTO definition_catalog (kind,id,version,registered_at) VALUES (?,?,?,?)", ["agent", "agent", "v1", 1])]));
  assert.throws(() => store.commit({ ...batch("catalog-absent", []), absent: [{ table: "definition_catalog", kind: "agent", id: "agent", version: "v1" }] }), error("REVISION_CONFLICT"));
  assert.equal(store.getCommit("catalog-absent"), null);
});

test("domain history is atomic with its operation and is not duplicated by replay", t => {
  const { store, path, track } = fixture(t);
  const operation = { ...batch("with-history", [write("INSERT INTO runs (id,principal_id,snapshot_json) VALUES (?,?,?)", ["history-run", "alice", { json: null }])]),
    events: [{ type: "run.accepted", subjectID: "history-run", data: { runID: "history-run" } }] };
  store.commit(operation);
  store.commit(operation);
  assert.equal(store.query("SELECT * FROM history WHERE operation_id=?", ["with-history"]).length, 1);
  const event = store.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["run.accepted", "history-run"]);
  assert.equal(event.length, 1);
  assert.equal(event[0]!.operation_id, null);
  assert.deepEqual(JSON.parse(event[0]!.data_json as string), { runID: "history-run" });
  const db = track(new DatabaseSync(path));
  db.exec("CREATE TRIGGER test_fail_event BEFORE INSERT ON history WHEN NEW.type='run.accepted' BEGIN SELECT RAISE(ABORT, 'injected event failure'); END");
  assert.throws(() => store.commit({ ...batch("failed-history", [write("INSERT INTO runs (id,principal_id,snapshot_json) VALUES (?,?,?)", ["rolled-back-run", "alice", { json: null }])]), events: operation.events }), error("INTERNAL_ERROR"));
  assert.equal(store.getCommit("failed-history"), null);
  assert.equal(store.query("SELECT * FROM runs WHERE id=?", ["rolled-back-run"]).length, 0);
  assert.equal(store.query("SELECT * FROM history WHERE type=?", ["run.accepted"]).length, 1);
});

test("failed migration rolls back all DDL and version markers; incompatible and prototype schemas stop", t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-migrate-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "broken.sqlite");
  const db = new DatabaseSync(path);
  migrate(db, 1);
  db.exec("CREATE TABLE validation_jobs (conflict TEXT)");
  assert.throws(() => migrate(db), /already exists/);
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM schema_migrations").get()!.n, 1);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='frame_candidates'").get(), undefined);
  db.exec("DROP TABLE validation_jobs; PRAGMA user_version=99");
  assert.throws(() => migrate(db), /Incompatible/);
  db.exec("PRAGMA user_version=1; UPDATE schema_migrations SET checksum='tampered'");
  assert.throws(() => migrate(db), /history mismatch/);
  db.close();
  assert.throws(() => new SQLiteStore(path), error("INTERNAL_ERROR"));
  const prototype = new DatabaseSync(join(dir, "prototype.sqlite"));
  prototype.exec("CREATE TABLE prototype_only(id TEXT)");
  assert.throws(() => migrate(prototype), /Not a formal Harness database/);
  assert.equal(prototype.prepare("SELECT name FROM sqlite_master WHERE name='schema_migrations'").get(), undefined);
  prototype.close();
});

test("startup rejects a missing schema object even with matching migration metadata", t => {
  const { path, store } = fixture(t);
  store.close();
  const damaged = new DatabaseSync(path);
  damaged.exec("DROP TRIGGER facts_immutable");
  damaged.close();
  assert.throws(() => new SQLiteStore(path), error("INTERNAL_ERROR"));
});

test("database open, read and SQL compilation failures use the uniform error boundary", t => {
  const { path, store } = fixture(t);
  assert.throws(() => new SQLiteStore(join(path, "missing", "db.sqlite")), error("INTERNAL_ERROR"));
  assert.throws(() => store.query("SELECT * FROM missing_table"), error("INTERNAL_ERROR"));
  assert.throws(() => store.commit(batch("malformed-sql", [write("UPDATE runs THIS IS NOT SQL")])), error("INVALID_ARGUMENT"));
  assert.equal(store.getCommit("malformed-sql"), null);
});

test("authoritative state, fact, frame acknowledgement, work and operation evidence commit together", t => {
  const { path, store } = fixture(t);
  seed(store);
  const input = batch("suspend-op", atomicWrites());
  const proof = store.commit(input);
  assert.equal(store.query("SELECT revision,frame_count FROM runs")[0].revision, 1);
  assert.equal(store.query("SELECT * FROM facts").length, 1);
  assert.equal(store.query("SELECT * FROM frame_facts").length, 1);
  assert.equal(store.query("SELECT * FROM frames")[0].state, "committed");
  assert.equal(store.query("SELECT * FROM work_items").length, 1);
  const before = snapshot(store);
  assert.deepEqual(store.commit(input), proof);
  assert.deepEqual(snapshot(store), before);
  assert.throws(() => store.commit({ ...input, request: { different: true } }), error("REQUEST_CONFLICT"));
  store.close();
  const reopened = new SQLiteStore(path);
  assert.deepEqual(reopened.getCommit("suspend-op"), proof);
  assert.deepEqual(reopened.commit(input), proof);
  assert.equal(reopened.query("SELECT * FROM history WHERE operation_id='suspend-op'").length, 1);
  reopened.close();
});

test("failure at every write boundary rolls back state, facts, work and evidence", t => {
  const { store } = fixture(t);
  seed(store);
  const before = snapshot(store);
  for (let i = 0; i <= atomicWrites().length; i++) {
    const writes = atomicWrites();
    writes.splice(i, 0, write("INSERT INTO runs (id,principal_id,snapshot_json) VALUES (?, ?, ?)", ["run-1", "alice", { json: null }]));
    assert.throws(() => store.commit(batch(`failed-${i}`, writes)), error("INTERNAL_ERROR"));
    assert.deepEqual(snapshot(store), before);
    assert.equal(store.getCommit(`failed-${i}`), null);
  }
});

test("independent SQLite connections enforce revision/epoch CAS, foreign keys and immutable facts/frames", t => {
  const { path, store, track } = fixture(t);
  seed(store);
  const competitor = track(new SQLiteStore(path, { coordinatorEpoch: store.coordinatorEpoch }));
  store.commit(batch("winner", [write("UPDATE runs SET revision=revision+1, epoch=epoch+1 WHERE id=? AND revision=? AND epoch=?", ["run-1", 0, 0])]));
  assert.throws(() => competitor.commit(batch("stale-revision", [write("UPDATE runs SET revision=revision+1 WHERE id=? AND revision=?", ["run-1", 0])])), error("REVISION_CONFLICT"));
  assert.throws(() => competitor.commit(batch("stale-epoch", [write("UPDATE runs SET revision=revision+1 WHERE id=? AND revision=? AND epoch=?", ["run-1", 1, 0])])), error("REVISION_CONFLICT"));
  assert.throws(() => store.commit(batch("bad-fk", [write("INSERT INTO facts(id,run_id,action_id,outcome_json) VALUES (?, ?, ?, ?)", ["f", "run-1", "missing", { json: { kind: "succeeded", value: 1 } }])])), error("INTERNAL_ERROR"));
  const raw = track(new DatabaseSync(path, { enableForeignKeyConstraints: true }));
  assert.throws(() => raw.prepare("INSERT INTO facts(id,run_id,action_id,outcome_json) VALUES (?,?,?,?)").run("f", "run-1", "missing", '{"kind":"succeeded","value":1}'),
    (failure: unknown) => !!failure && typeof failure === "object" && "errcode" in failure && failure.errcode === 787);
  assert.throws(() => store.commit(batch("mutate-frame", [write("UPDATE frames SET input_json=? WHERE id=?", [{ json: null }, "frame-1"])])), error("INTERNAL_ERROR"));
  assert.equal(store.getCommit("stale-revision"), null);
});

test("busy timeout is finite and does not leave a partial commit", t => {
  const { path, store, track } = fixture(t);
  seed(store);
  const locked = track(new DatabaseSync(path));
  const contender = track(new SQLiteStore(path, { busyTimeoutMs: 1 }));
  locked.exec("BEGIN IMMEDIATE");
  assert.throws(() => contender.commit(batch("busy", [write("UPDATE runs SET revision=1 WHERE id='run-1'")])), error("INTERNAL_ERROR"));
  locked.exec("ROLLBACK");
  assert.equal(store.getCommit("busy"), null);
  assert.equal(store.query("SELECT revision FROM runs")[0].revision, 0);
});

test("COMMIT errors before/after SQLite commit remain uncertain and freeze further writes", t => {
  const { path, store, track } = fixture(t);
  seed(store);
  const original = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT") throw new Error("injected before COMMIT");
    return original.call(this, sql);
  });
  assert.throws(() => store.commit(batch("commit-before", [write("UPDATE runs SET revision=1 WHERE id='run-1'")])), error("INTERNAL_ERROR", "uncertain"));
  assert.equal(store.getCommit("commit-before"), null); // null alone does not resolve a live Core unknown.
  assert.throws(() => store.commit(batch("another", [])), error("INTERNAL_ERROR", "uncertain"));
  t.mock.restoreAll();
  store.close();
  const reopened = track(new SQLiteStore(path));
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    const value = original.call(this, sql);
    if (sql === "COMMIT") throw new Error("injected after COMMIT / lost acknowledgement");
    return value;
  });
  assert.throws(() => reopened.commit(batch("commit-after", [write("UPDATE runs SET revision=1 WHERE id='run-1'")])), error("INTERNAL_ERROR", "uncertain"));
  assert.equal(reopened.getCommit("commit-after")!.operationID, "commit-after");
  assert.equal(reopened.query("SELECT revision FROM runs")[0].revision, 1);
  t.mock.restoreAll();
});

test("transaction boundary accepts plain SQL data only and never invokes getters or plugin callbacks", t => {
  const { store } = fixture(t);
  let called = 0;
  const invalid = Object.defineProperty({}, "writes", { enumerable: true, get() { called++; return []; } });
  assert.throws(() => store.commit(invalid as never), error("INVALID_ARGUMENT"));
  assert.throws(() => store.commit((() => { called++; }) as never), error("INVALID_ARGUMENT"));
  assert.throws(() => store.commit({ ...batch("io", []), callback: async () => { called++; } } as never), error("INVALID_ARGUMENT"));
  assert.throws(() => store.commit(batch("ddl", [write("CREATE TABLE forbidden (id TEXT)")])), error("INVALID_ARGUMENT"));
  assert.throws(() => store.commit(batch("multi", [write("UPDATE runs SET revision=1; DELETE FROM facts")])), error("INVALID_ARGUMENT"));
  assert.equal(called, 0);
  assert.equal(store.query("SELECT * FROM history").length, 0);
});

test("restricted canonical JSON applies to persisted SQL literals and parameters, not only envelopes", t => {
  const { store } = fixture(t);
  for (const json of ['{"n":1e999}', '{"n":1e-999}', '{"n":9007199254740992}', '{"a":1,"a":2}', '{"z":1,"a":2}']) {
    assert.throws(() => store.commit(batch(`invalid-json-${json}`, [write("INSERT INTO runs(id,principal_id,snapshot_json) VALUES(?,?,?)", ["bad", "alice", json])])), error("INVALID_ARGUMENT"));
    assert.equal(store.query("SELECT * FROM runs").length, 0);
  }
  assert.throws(() => store.commit(batch("json-literal", [write("INSERT INTO runs(id,principal_id,snapshot_json) VALUES('bad','alice','{\"n\":1e999}')")])), error("INVALID_ARGUMENT"));
  assert.equal(store.query("SELECT * FROM history").length, 0);
});

test("SQL comments and caller RETURNING cannot hide changed rows or JSON checks", t => {
  const { store } = fixture(t);
  for (const suffix of [" --", " /* hidden */", " RETURNING 1 AS safe --"]) {
    assert.throws(() => store.commit(batch(`sql-bypass-${suffix}`, [write(`INSERT INTO runs(id,principal_id,snapshot_json) VALUES(?,?,?)${suffix}`, ["bad", "alice", '{"n":1e999}'], 0)])), error("INVALID_ARGUMENT"));
    assert.equal(store.query("SELECT * FROM runs").length, 0);
    assert.equal(store.query("SELECT * FROM history").length, 0);
  }
});

test("command identity/rejection constraints and required recovery facts are retained", t => {
  const { store } = fixture(t);
  seed(store);
  store.commit(batch("fact-commit", atomicWrites()));
  store.commit(batch("pending-command", [write("INSERT INTO commands VALUES(?,?,?,?,?,?,?,?,?,?)", ["alice", "key", "submit", { json: { a: 1 } }, "fingerprint", "pending", null, null, 1, 1])]));
  assert.throws(() => store.commit(batch("change-command", [write("UPDATE commands SET request_json=? WHERE request_key=?", [{ json: { a: 2 } }, "key"])])), error("INTERNAL_ERROR"));
  assert.throws(() => store.commit(batch("uncertain-rejection", [write("UPDATE commands SET status='rejected',error_json=? WHERE request_key=?", [{ json: { disposition: "uncertain" } }, "key"])])), error("INTERNAL_ERROR"));
  for (const table of ["commands", "facts", "frames"]) {
    assert.throws(() => store.commit(batch(`delete-${table}`, [write(`DELETE FROM ${table}`)])), error("INTERNAL_ERROR"));
  }
  assert.equal(store.query("SELECT status FROM commands")[0].status, "pending");
  assert.equal(store.query("SELECT * FROM facts").length, 1);
});

test("preparation candidate, round deadline and assignment generation persist without restart extension", t => {
  const { path, store } = fixture(t);
  seed(store);
  const clock = new ManualClock(1000);
  const round = batch("round", [
    write("INSERT INTO frame_candidates VALUES (?, ?, ?)", ["frame-1", { json: { kind: "complete" } }, clock.now()]),
    write("INSERT INTO prepare_rounds VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ["round-1", "frame", "frame-1", "alice", "output", 1, 100, clock.now(), 1100, "pending"]),
    write("INSERT INTO validation_jobs(id,round_id,payload_json,state) VALUES (?, ?, ?, ?)", ["job-1", "round-1", { json: { frame: "frame-1", principal: "alice", ref: { id: "echo", version: "1" }, value: 1 } }, "pending"]),
  ]);
  store.commit(round);
  store.commit(batch("assign-1", [write("UPDATE validation_jobs SET state='assigned', assignment_id=?, assignment_epoch=assignment_epoch+1, node_incarnation=?, assignment_deadline_at=? WHERE id=? AND assignment_epoch=?", ["assignment-1", "node-1", 1040, "job-1", 0])]));
  clock.advance(50);
  store.commit(batch("assign-2", [write("UPDATE validation_jobs SET assignment_id=?, assignment_epoch=assignment_epoch+1, node_incarnation=?, assignment_deadline_at=? WHERE id=? AND assignment_epoch=?", ["assignment-2", "node-2", 1090, "job-1", 1])]));
  assert.throws(() => store.commit(batch("late-report", [write("UPDATE validation_jobs SET state='accepted', report_json=? WHERE id=? AND assignment_id=? AND assignment_epoch=?", [{ json: { valid: true } }, "job-1", "assignment-1", 1])])), error("REVISION_CONFLICT"));
  assert.throws(() => store.commit(batch("extend", [write("UPDATE prepare_rounds SET deadline_at=1200 WHERE id='round-1'")])), error("INTERNAL_ERROR"));
  assert.throws(() => store.commit(batch("assignment-too-long", [write("UPDATE validation_jobs SET assignment_deadline_at=1200 WHERE id='job-1'")])), error("INTERNAL_ERROR"));
  store.close();
  const reopened = new SQLiteStore(path, { clock });
  assert.equal(reopened.query("SELECT deadline_at FROM prepare_rounds")[0].deadline_at, 1100);
  assert.equal(reopened.query("SELECT assignment_epoch FROM validation_jobs")[0].assignment_epoch, 2);
  assert.equal(reopened.query("SELECT * FROM frame_candidates").length, 1);
  assert.equal(reopened.query("SELECT state FROM frames")[0].state, "open");
  assert.equal(reopened.query("SELECT frame_count FROM runs")[0].frame_count, 0);
  reopened.close();
});

test("rollback oracle self-check detects an out-of-band frame mutation (not V07/V14 mutation coverage)", t => {
  const { path, store } = fixture(t);
  seed(store);
  const before = snapshot(store);
  const unsafe = new DatabaseSync(path);
  unsafe.exec("UPDATE frames SET state='committed' WHERE id='frame-1'");
  unsafe.close();
  assert.throws(() => store.commit(batch("broken-atomicity", [write("INSERT INTO runs (id,principal_id,revision,epoch,frame_count,snapshot_json) VALUES (?,?,?,?,?,?)", ["run-1", "alice", 0, 0, 0, { json: null }])])), error("INTERNAL_ERROR"));
  assert.throws(() => assert.deepEqual(snapshot(store), before), assert.AssertionError);
});

test("v2 upgrade preserves jobs and allows never-assigned work to be superseded atomically", t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-v2-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "v2.sqlite");
  const old = new DatabaseSync(path);
  migrate(old, 2);
  old.exec("INSERT INTO prepare_rounds VALUES ('round','command','submit','alice','input',1,100,1000,1100,'pending')");
  old.exec("INSERT INTO validation_jobs(id,round_id,payload_json,state) VALUES ('job','round','null','pending')");
  old.exec("INSERT INTO validation_jobs VALUES ('assigned','round','null','assigned','a',1,'node',1050,NULL)");
  const request = { expectedRevision: 0, target: "run" };
  old.prepare("INSERT INTO history(id,operation_id,type,subject_id,at,request_json,data_json,result_json) VALUES (?,?,?,?,?,?,?,?)").run(
    "h", "legacy", "test.committed", "run-1", 7,
    canonicalJson({ kind: "test.committed", subjectID: "run-1", request, writes: [{ generated: "old-id" }], evidence: {}, result: { old: true } }), "{}", '{"old":true}',
  );
  old.close();
  const store = new SQLiteStore(path);
  try {
    assert.equal(store.query("SELECT assignment_id FROM validation_jobs WHERE id='assigned'")[0].assignment_id, "a");
    store.commit(batch("replace-unassigned", [
      write("UPDATE validation_jobs SET state='superseded' WHERE id='job' AND state='pending'"),
      write("INSERT INTO validation_jobs(id,round_id,payload_json,state) VALUES (?,?,?,?)", ["replacement", "round", { json: { version: "2" } }, "pending"]),
    ]));
    assert.deepEqual({ ...store.query("SELECT state,assignment_id,assignment_epoch FROM validation_jobs WHERE id='job'")[0] },
      { state: "superseded", assignment_id: null, assignment_epoch: 0 });
    assert.throws(() => store.commit(batch("invalid-assigned", [write("UPDATE validation_jobs SET state='assigned' WHERE id='replacement'")])), error("INTERNAL_ERROR"));
    const receipt = store.getCommit("legacy");
    assert.deepEqual(store.commit({ ...batch("legacy", []), request }), receipt);
    assert.equal(store.query("SELECT request_json FROM history WHERE operation_id='legacy'")[0].request_json, canonicalJson(request));
    assert.equal(store.query("SELECT length(request_hash) n FROM history WHERE operation_id='legacy'")[0].n, 64);
  } finally { store.close(); }
});

test("coordinator takeover fences every old write, while observers never claim authority", t => {
  const { path, store, track } = fixture(t);
  seed(store);
  const observer = track(new SQLiteStore(path, { readOnly: true }));
  assert.equal(observer.coordinatorEpoch, store.coordinatorEpoch);
  assert.throws(() => observer.commit(batch("observer-write", [])), error("STATE_CONFLICT"));
  store.commit(batch("before-takeover", []));
  const newer = track(new SQLiteStore(path));
  assert.equal(newer.coordinatorEpoch, store.coordinatorEpoch + 1);
  for (const input of [batch("stale-empty", []), batch("seed", []), batch("stale-change", [write("UPDATE runs SET revision=1")])]) {
    assert.throws(() => store.commit(input), error("REVISION_CONFLICT"));
  }
  newer.commit(batch("new-authority", [write("UPDATE runs SET revision=1 WHERE revision=0")]));
  assert.equal(observer.query("SELECT revision FROM runs")[0].revision, 1);
  assert.equal(newer.getCommit("stale-change"), null);
  assert.throws(() => new SQLiteStore(path, { coordinatorEpoch: store.coordinatorEpoch }), error("INTERNAL_ERROR"));
});

test("semantic operation replay ignores regenerated SQL artifacts and history does not duplicate writes", t => {
  const { store } = fixture(t);
  const payload = "x".repeat(512 * 1024);
  const original = batch("large", [write("INSERT INTO runs(id,principal_id,snapshot_json) VALUES (?,?,?)", ["run", "alice", { json: { payload } }])]);
  const proof = store.commit(original);
  const replay = { ...original, writes: [write("INSERT INTO runs(id,principal_id,snapshot_json) VALUES (?,?,?)", ["regenerated-id", "alice", { json: { timestamp: 12345 } }])], evidence: { rebuilt: true }, result: { rebuilt: true } };
  assert.deepEqual(store.commit(replay), proof);
  assert.equal(store.query("SELECT * FROM runs").length, 1);
  const history = store.query("SELECT request_json,request_hash FROM history")[0];
  assert.equal(history.request_json, '{"key":"large"}');
  assert.equal((history.request_hash as string).length, 64);
  for (const change of [{ request: { key: "different" } }, { kind: "other" }, { subjectID: "other" }]) {
    assert.throws(() => store.commit({ ...replay, ...change }), error("REQUEST_CONFLICT"));
  }
});

test("JSON bindings encode before BEGIN; renewal and receipt replay never parse JSON under the write lock", t => {
  const { store } = fixture(t);
  seed(store);
  const large = batch("large-receipt", [write("UPDATE runs SET snapshot_json=? WHERE id=?", [{ json: { data: "x".repeat(512 * 1024) } }, "run-1"])]);
  large.result = { data: "y".repeat(512 * 1024) };
  let locked = false;
  const exec = DatabaseSync.prototype.exec;
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    const result = exec.call(this, sql);
    locked = this.isTransaction;
    return result;
  });
  t.mock.method(JSON, "parse", (...args: Parameters<typeof JSON.parse>) => { assert.equal(locked, false, "JSON parse held the write lock"); return parse(...args); });
  t.mock.method(JSON, "stringify", (...args: Parameters<typeof JSON.stringify>) => { assert.equal(locked, false, "JSON encoding held the write lock"); return stringify(...args); });
  const receipt = store.commit(large);
  store.commit(batch("renew", [write("UPDATE runs SET revision=revision+1 WHERE id=? AND revision=?", ["run-1", 0])]));
  assert.deepEqual(store.commit(large), receipt);
  t.mock.restoreAll();
  assert.equal(store.query("SELECT revision FROM runs")[0].revision, 1);
  for (const expression of ["'null'", "json_object('x',1)", "snapshot_json", "? || ''"]) {
    assert.throws(() => store.commit(batch(`json-expression-${expression}`, [write(`UPDATE runs SET snapshot_json=${expression}`, expression.includes("?") ? ["null"] : [])])), error("INVALID_ARGUMENT"));
  }
  store.commit(batch("canonical-binding", [write("UPDATE runs SET snapshot_json=?", [{ json: { z: 1, a: 2 } }])]));
  assert.equal(store.query("SELECT snapshot_json FROM runs")[0].snapshot_json, '{"a":2,"z":1}');
});

test("failed COMMIT plus failed rollback cannot expose dirty receipts or query results", t => {
  const { path, store, track } = fixture(t);
  seed(store);
  const original = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" || sql === "ROLLBACK") throw new Error("injected unresolved transaction");
    return original.call(this, sql);
  });
  assert.throws(() => store.commit(batch("dirty", [write("UPDATE runs SET revision=1")])), error("INTERNAL_ERROR", "uncertain"));
  assert.throws(() => store.getCommit("dirty"), error("INTERNAL_ERROR", "uncertain"));
  assert.throws(() => store.query("SELECT revision FROM runs"), error("INTERNAL_ERROR", "uncertain"));
  assert.throws(() => store.domainID, error("INTERNAL_ERROR", "uncertain"));
  const reader = track(new DatabaseSync(path, { readOnly: true }));
  assert.equal(reader.prepare("SELECT count(*) n FROM history WHERE operation_id='dirty'").get()!.n, 0);
  t.mock.restoreAll();
  store.close();
  const reopened = track(new SQLiteStore(path));
  assert.equal(reopened.getCommit("dirty"), null);
  assert.equal(reopened.query("SELECT revision FROM runs")[0].revision, 0);
});

test("SQL integer literals and arithmetic cannot create unreadable ownership/revision values", t => {
  const { store } = fixture(t);
  seed(store);
  assert.throws(() => store.commit(batch("unsafe-literal", [write("UPDATE runs SET epoch=9007199254740992")])), error("INVALID_ARGUMENT"));
  assert.throws(() => store.commit(batch("unsafe-increment", [write("UPDATE runs SET epoch=epoch+9007199254740992")])), error("INVALID_ARGUMENT"));
  store.commit(batch("last-safe", [write("UPDATE runs SET epoch=?,revision=? WHERE id=?", [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, "run-1"])]));
  for (const column of ["epoch", "revision"]) {
    assert.throws(() => store.commit(batch(`exhausted-${column}`, [write(`UPDATE runs SET ${column}=${column}+1 WHERE id=?`, ["run-1"])])), error("REVISION_CONFLICT"));
    assert.equal(store.getCommit(`exhausted-${column}`), null);
  }
  assert.equal(store.query("SELECT epoch,revision FROM runs")[0].epoch, Number.MAX_SAFE_INTEGER);
  assert.equal(store.query("SELECT epoch,revision FROM runs")[0].revision, Number.MAX_SAFE_INTEGER);
  store.commit(batch("safe-decrement", [write("UPDATE runs SET epoch=epoch-1 WHERE id=?", ["run-1"])]));
  assert.equal(store.query("SELECT epoch FROM runs")[0].epoch, Number.MAX_SAFE_INTEGER - 1);
});

test("deferred coordinator preparation cannot claim or commit before explicit activation", t => {
  const { path, store, track } = fixture(t);
  seed(store);
  const originalEpoch = store.coordinatorEpoch;
  const prepared = track(new SQLiteStore(path, { deferAuthority: true }));
  assert.equal(prepared.coordinatorEpoch, 0);
  assert.equal(store.query("SELECT coordinator_epoch FROM domain")[0].coordinator_epoch, originalEpoch);
  assert.throws(() => prepared.assertAuthority(), error("EXECUTION_FENCED"));
  assert.throws(() => prepared.commit(batch("not-active", [])), error("EXECUTION_FENCED"));
  store.assertAuthority();
  store.commit(batch("still-authoritative", []));
  prepared.close();
  store.assertAuthority();
  assert.equal(store.getCommit("not-active"), null);
});

test("explicit activation is monotonic and single-use; read-only observers remain readable", t => {
  const { path, store, track } = fixture(t);
  const observer = track(new SQLiteStore(path, { readOnly: true }));
  const prepared = track(new SQLiteStore(path, { deferAuthority: true }));
  const epoch = store.coordinatorEpoch;
  assert.equal(prepared.claimAuthority(), epoch + 1);
  prepared.assertAuthority();
  assert.throws(() => store.assertAuthority(), error("EXECUTION_FENCED"));
  assert.throws(() => prepared.claimAuthority(), error("STATE_CONFLICT"));
  assert.throws(() => observer.claimAuthority(), error("STATE_CONFLICT"));
  assert.throws(() => observer.assertAuthority(), error("EXECUTION_FENCED"));
  assert.equal(observer.query("SELECT coordinator_epoch FROM domain")[0].coordinator_epoch, epoch + 1);
  assert.throws(() => new SQLiteStore(path, { deferAuthority: true, readOnly: true }), error("INVALID_ARGUMENT"));
  assert.throws(() => new SQLiteStore(path, { deferAuthority: true, coordinatorEpoch: epoch + 1 }), error("INVALID_ARGUMENT"));
});

test("activation acknowledgement loss freezes the prepared store and never rolls the epoch back", t => {
  const { path, store, track } = fixture(t);
  const prepared = track(new SQLiteStore(path, { deferAuthority: true }));
  const observer = track(new SQLiteStore(path, { readOnly: true }));
  const before = store.coordinatorEpoch;
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function(this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql.startsWith("UPDATE domain SET coordinator_epoch=coordinator_epoch+1")) {
      const get = statement.get.bind(statement);
      Object.defineProperty(statement, "get", { value: (...params: Parameters<typeof get>) => {
        get(...params);
        throw new Error("injected after authority commit");
      } });
    }
    return statement;
  });
  assert.throws(() => prepared.claimAuthority(), error("INTERNAL_ERROR", "uncertain"));
  assert.equal(observer.query("SELECT coordinator_epoch FROM domain")[0].coordinator_epoch, before + 1);
  assert.throws(() => prepared.assertAuthority(), error("INTERNAL_ERROR", "uncertain"));
  assert.throws(() => prepared.claimAuthority(), error("INTERNAL_ERROR", "uncertain"));
  assert.throws(() => prepared.commit(batch("unconfirmed-authority", [])), error("INTERNAL_ERROR", "uncertain"));
  prepared.close();
  assert.equal(observer.query("SELECT coordinator_epoch FROM domain")[0].coordinator_epoch, before + 1);
  assert.throws(() => store.assertAuthority(), error("EXECUTION_FENCED"));
  t.mock.restoreAll();
  const recovered = track(new SQLiteStore(path));
  assert.equal(recovered.coordinatorEpoch, before + 2);
});


test("T06 Driver queues use bounded route and deadline indexes without sorting", t => {
  const { path } = fixture(t);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
  for (const [sql, args, index] of [
    ["SELECT * FROM driver_jobs WHERE coordinator_epoch=? AND state='pending' AND agent_id=? AND agent_version=? AND id>? ORDER BY id LIMIT 64", [1, "agent", "1", ""], "driver_jobs_ready"],
    ["SELECT * FROM driver_jobs WHERE coordinator_epoch=? AND state='assigned' AND agent_id=? AND agent_version=? AND assignment_deadline_at<=? AND (assignment_deadline_at,id)>(?,?) ORDER BY assignment_deadline_at,id LIMIT 64", [1, "agent", "1", 100, 0, ""], "driver_jobs_expired"],
  ] as const) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => String(row.detail)).join(" ");
    assert.match(plan, new RegExp(index));
    assert.doesNotMatch(plan, /TEMP B-TREE|SCAN driver_jobs/i);
  }
  } finally { db.close(); }
});
