// Isolated research prototype. Never opens a Harness database or installs this schema.
// Run from package/: node harness/scripts/prototype-t20-tree-budget.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldImmediate } from "node:timers/promises";

const canonical = value => JSON.stringify(sort(value));
function sort(value) {
  if (Array.isArray(value)) return value.map(sort);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])]));
  return value;
}
const size = value => Buffer.byteLength(canonical(value), "utf8");
const reasonBytes = value => Buffer.byteLength(JSON.stringify(value), "utf8") - 2;
const uuid = "00000000-0000-0000-0000-000000000000";
const max = Number.MAX_SAFE_INTEGER;

// Two representative cancellation projections only; not a global upper bound.
function projections(snapshot, reason) {
  const cancellation = { source: "parent", requestedAt: max, reason };
  const outcome = { kind: "cancelled", reason };
  const evidence = { childRunID: snapshot.childRunID, operationID: uuid };
  const observation = { id: `trusted:${"0".repeat(64)}`, attemptID: null, source: "remote", observedAt: max, result: outcome, evidence,
    validationError: null, measurements: [], reported: { payload: outcome, evidence, measurements: [] }, validated: true, acceptedAsOutcome: false };
  const view = { ...snapshot, revision: max, updatedAt: max, cancelRequested: true, cancellation, outcome, settledAt: max, latestObservation: observation };
  const envelope = result => ({ protocolVersion: "harness/1", requestID: uuid, binding: { domainID: "domain", principalID: "owner" }, ok: true, result });
  const history = { id: uuid, sequence: max, at: max, runID: snapshot.runID, actionID: snapshot.id, attemptID: null, type: "action.observed", data: { actionID: snapshot.id, observation } };
  return [size(envelope(view)), size(envelope({ items: [history], nextCursor: "A".repeat(111) }))];
}
function calculate(snapshot) {
  const base = projections(snapshot, ""), one = projections(snapshot, "x");
  return base.map((n, i) => ({ base: n, copies: one[i] - n }));
}
function open(path) {
  const db = new DatabaseSync(path); db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;"); return db;
}
function schema(db) {
  db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, root_id TEXT, snapshot_json TEXT);
    CREATE TABLE actions(id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), revision INTEGER NOT NULL, snapshot_json TEXT);
    CREATE TABLE observations(id TEXT PRIMARY KEY, action_id TEXT NOT NULL REFERENCES actions(id), snapshot_json TEXT NOT NULL);
    CREATE TABLE tree_generation(root_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, complete INTEGER NOT NULL);
    CREATE TABLE budget_items(action_id TEXT NOT NULL REFERENCES actions(id), root_id TEXT NOT NULL, projection TEXT NOT NULL,
      source_revision INTEGER NOT NULL, base_bytes INTEGER NOT NULL, reason_copies INTEGER NOT NULL, PRIMARY KEY(action_id,projection));
    CREATE INDEX budget_by_root ON budget_items(root_id,action_id,projection);
    CREATE TABLE migration_issues(kind TEXT NOT NULL, subject_id TEXT NOT NULL);`);
}
const row = (db, root) => db.prepare("SELECT generation,complete FROM tree_generation WHERE root_id=?").get(root);
function transaction(db, f) { db.exec("BEGIN IMMEDIATE"); try { const result = f(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; } }
function update(db, rootID, next, expectedRevision, kind, failAt) {
  // Prepare projection outside the write lock; authoritative callers would do the same.
  const budget = calculate(next), encoded = canonical(next);
  return transaction(db, () => {
    const before = row(db, rootID); assert(before && before.complete === 1);
    if (kind === "new") db.prepare("INSERT INTO actions VALUES(?,?,?,?)").run(next.id, next.runID, next.revision, encoded);
    else assert.equal(db.prepare("UPDATE actions SET revision=?,snapshot_json=? WHERE id=? AND revision=?").run(next.revision, encoded, next.id, expectedRevision).changes, 1);
    if (kind === "observation") db.prepare("INSERT INTO observations VALUES(?,?,?)").run(next.latestObservation.id, next.id, canonical(next.latestObservation));
    db.prepare("DELETE FROM budget_items WHERE action_id=?").run(next.id);
    for (const [i, item] of budget.entries()) db.prepare("INSERT INTO budget_items VALUES(?,?,?,?,?,?)").run(next.id, rootID, i ? "history" : "view", next.revision, item.base, item.copies);
    if (failAt === "after-budget") throw new Error("injected before generation");
    assert.equal(db.prepare("UPDATE tree_generation SET generation=generation+1 WHERE root_id=? AND generation=?").run(rootID, before.generation).changes, 1);
    return before.generation + 1;
  });
}
async function scan(db, rootID, reason, onPage) {
  const generation = row(db, rootID); assert(generation && generation.complete === 1);
  let lastAction = "", lastProjection = "", highest = 0, pages = 0;
  for (;;) {
    const rows = db.prepare("SELECT action_id,projection,base_bytes,reason_copies FROM budget_items WHERE root_id=? AND (action_id,projection)>(?,?) ORDER BY action_id,projection LIMIT 32").all(rootID, lastAction, lastProjection);
    if (!rows.length) break;
    pages++;
    for (const item of rows) highest = Math.max(highest, item.base_bytes + item.reason_copies * reasonBytes(reason));
    lastAction = rows.at(-1).action_id; lastProjection = rows.at(-1).projection;
    if (onPage) { const callback = onPage; onPage = null; await callback(); }
    assert.equal(db.isTransaction, false, "never retain a database transaction across the yield");
    await yieldImmediate();
  }
  return { generation: generation.generation, highest, pages };
}
function accept(db, rootID, expected, reason) {
  return transaction(db, () => {
    // Single generation CAS and original reason are in the same transaction.
    const current = db.prepare("UPDATE tree_generation SET generation=generation+1 WHERE root_id=? AND generation=? AND complete=1").run(rootID, expected);
    if (current.changes !== 1) return false;
    db.prepare("INSERT INTO cancel_receipts VALUES(?,?)").run(rootID, reason);
    return true;
  });
}
// Model a previous schema separately. The prototype marks it incomplete; it
// does not interpret absence of an index as proof that no Action exists.
function upgradeLegacy(db) {
  transaction(db, () => {
    db.exec(`CREATE TABLE tree_generation(root_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, complete INTEGER NOT NULL);
      CREATE TABLE budget_items(action_id TEXT NOT NULL, root_id TEXT NOT NULL, projection TEXT NOT NULL,
        source_revision INTEGER NOT NULL, base_bytes INTEGER NOT NULL, reason_copies INTEGER NOT NULL, PRIMARY KEY(action_id,projection));
      CREATE INDEX budget_by_root ON budget_items(root_id,action_id,projection);
      CREATE TABLE migration_issues(kind TEXT NOT NULL, subject_id TEXT NOT NULL);`);
    db.prepare("INSERT INTO tree_generation SELECT DISTINCT root_id,0,0 FROM runs WHERE root_id IS NOT NULL").run();
    db.prepare("INSERT INTO migration_issues SELECT 'UNSCOPED_RUN',id FROM runs WHERE root_id IS NULL OR snapshot_json IS NULL").run();
    db.prepare("INSERT INTO migration_issues SELECT 'MISSING_SNAPSHOT',id FROM actions WHERE snapshot_json IS NULL").run();
  });
}
async function triggerExperiment(path) {
  const db = open(path);
  try {
    schema(db);
    db.exec(`CREATE TABLE facts(id TEXT PRIMARY KEY,action_id TEXT NOT NULL REFERENCES actions(id));
      CREATE TABLE cancellation_barriers(id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES runs(id));
      INSERT INTO runs VALUES('trigger-root','trigger-root','{}'); INSERT INTO tree_generation VALUES('trigger-root',0,1);
      CREATE TRIGGER root_run_insert AFTER INSERT ON runs WHEN NEW.root_id IS NOT NULL BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=NEW.root_id;
      END;
      CREATE TRIGGER root_run_update AFTER UPDATE OF snapshot_json ON runs WHEN NEW.snapshot_json IS NOT OLD.snapshot_json BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=NEW.root_id;
      END;
      CREATE TRIGGER root_action_insert AFTER INSERT ON actions BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=(SELECT root_id FROM runs WHERE id=NEW.run_id);
      END;
      CREATE TRIGGER root_action_update AFTER UPDATE OF snapshot_json ON actions WHEN NEW.snapshot_json IS NOT OLD.snapshot_json BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=(SELECT root_id FROM runs WHERE id=NEW.run_id);
      END;
      CREATE TRIGGER root_observation_insert AFTER INSERT ON observations BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=(SELECT r.root_id FROM actions a JOIN runs r ON r.id=a.run_id WHERE a.id=NEW.action_id);
      END;
      CREATE TRIGGER root_fact_insert AFTER INSERT ON facts BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=(SELECT r.root_id FROM actions a JOIN runs r ON r.id=a.run_id WHERE a.id=NEW.action_id);
      END;
      CREATE TRIGGER root_barrier_insert AFTER INSERT ON cancellation_barriers BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=(SELECT root_id FROM runs WHERE id=NEW.run_id);
      END;`);
    const generation = () => row(db, "trigger-root").generation;
    db.exec("INSERT INTO runs VALUES('trigger-child','trigger-root','{}'); INSERT INTO actions VALUES('trigger-action','trigger-child',0,'{}');");
    assert.equal(generation(), 2);
    db.exec("UPDATE runs SET snapshot_json=snapshot_json WHERE id='trigger-child'; UPDATE actions SET revision=revision+0 WHERE id='trigger-action'; UPDATE actions SET snapshot_json=snapshot_json WHERE id='trigger-action';");
    assert.equal(generation(), 2, "no-op ownership guards do not advance generation");
    db.exec("UPDATE actions SET snapshot_json='{\"checkpoint\":1}',revision=1 WHERE id='trigger-action'");
    assert.equal(generation(), 3);
    db.exec("INSERT INTO observations VALUES('late','trigger-action','{}'); INSERT INTO facts VALUES('fact','trigger-action'); INSERT INTO cancellation_barriers VALUES('barrier','trigger-child');");
    assert.equal(generation(), 6);
    assert.throws(() => transaction(db, () => { db.exec("UPDATE actions SET snapshot_json='{\"checkpoint\":2}' WHERE id='trigger-action'"); throw new Error("rollback"); }));
    assert.equal(generation(), 6); assert.equal(db.prepare("SELECT snapshot_json FROM actions WHERE id='trigger-action'").get().snapshot_json, '{"checkpoint":1}');
    const stale = generation(); db.exec("INSERT INTO observations VALUES('later','trigger-action','{}')");
    assert.equal(db.prepare("UPDATE tree_generation SET generation=generation+1 WHERE root_id=? AND generation=?").run("trigger-root", stale).changes, 0);
    // A trigger-only generation cannot manufacture the corresponding byte
    // budget. A fresh scan of stale rows can still pass its O(1) CAS.
    const source = { id: "trigger-action", runID: "trigger-child", childRunID: "remote", revision: 2, input: "small", config: null, checkpoint: null, latestObservation: null };
    db.prepare("UPDATE actions SET revision=?,snapshot_json=? WHERE id=?").run(source.revision, canonical(source), source.id);
    for (const [i, item] of calculate(source).entries()) db.prepare("INSERT INTO budget_items VALUES(?,?,?,?,?,?)").run(source.id, "trigger-root", i ? "history" : "view", source.revision, item.base, item.copies);
    const grown = { ...source, revision: 3, input: "x".repeat(4000) };
    db.prepare("UPDATE actions SET revision=?,snapshot_json=? WHERE id=?").run(grown.revision, canonical(grown), grown.id);
    const freshStale = await scan(db, "trigger-root", "reason");
    const actual = Math.max(...projections(grown, "reason"));
    assert(actual > freshStale.highest);
    assert.equal(db.prepare("UPDATE tree_generation SET generation=generation+1 WHERE root_id=? AND generation=?").run("trigger-root", freshStale.generation).changes, 1);
    assert.notEqual(db.prepare("SELECT revision FROM actions WHERE id=?").get(grown.id).revision, db.prepare("SELECT source_revision FROM budget_items WHERE action_id=? LIMIT 1").get(grown.id).source_revision);
    return { generation: generation(), noOpGuards: "unchanged", rollback: "atomic", lateObservationCAS: "rejected", triggerOnly: "fresh generation accepts stale budget", indexedBytes: freshStale.highest, actualBytes: actual };
  } finally { db.close(); }
}
async function directScanExperiment(path) {
  const db = open(path);
  try {
    schema(db);
    db.exec(`CREATE TABLE cancel_receipts(root_id TEXT PRIMARY KEY,reason TEXT NOT NULL);
      INSERT INTO runs VALUES('direct','direct','{}'); INSERT INTO tree_generation VALUES('direct',0,1);
      CREATE TRIGGER direct_action_insert AFTER INSERT ON actions BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=(SELECT root_id FROM runs WHERE id=NEW.run_id);
      END;
      CREATE TRIGGER direct_action_update AFTER UPDATE OF snapshot_json ON actions WHEN NEW.snapshot_json IS NOT OLD.snapshot_json BEGIN
        UPDATE tree_generation SET generation=generation+1 WHERE root_id=(SELECT root_id FROM runs WHERE id=NEW.run_id);
      END;`);
    const first = { id: "direct-action", runID: "direct", revision: 0, latestObservation: null, input: null, config: null };
    db.prepare("INSERT INTO actions VALUES(?,?,?,?)").run(first.id, first.runID, first.revision, canonical(first));
    const reason = "界".repeat(1000), limit = 8000;
    const capacityView = (snapshot, value) => ({ ...snapshot, revision: max, cancelRequested: true,
      cancellation: { source: "parent", requestedAt: max, reason: value }, outcome: { kind: "cancelled", reason: value }, updatedAt: max, settledAt: max });
    const envelope = result => ({ protocolVersion: "harness/1", requestID: uuid, binding: { domainID: "domain", principalID: "owner" }, ok: true, result });
    const directScan = async onPage => {
      const generation = row(db, "direct").generation; let last = "", highest = 0;
      for (;;) {
        const items = db.prepare("SELECT id,snapshot_json FROM actions WHERE run_id=? AND id>? ORDER BY id LIMIT 32").all("direct", last);
        if (!items.length) break;
        for (const item of items) highest = Math.max(highest, size(envelope(capacityView(JSON.parse(item.snapshot_json), reason))));
        last = items.at(-1).id;
        if (onPage) { const callback = onPage; onPage = null; await callback(); }
        assert.equal(db.isTransaction, false); await yieldImmediate();
      }
      return { generation, highest };
    };
    const stale = await directScan(async () => {
      db.prepare("UPDATE actions SET revision=?,snapshot_json=? WHERE id=?").run(1, canonical({ ...first, revision: 1, checkpoint: { revision: 1, value: "saved" } }), first.id);
    });
    assert.equal(accept(db, "direct", stale.generation, reason), false);
    const current = await directScan(); assert(current.highest < limit);
    assert.equal(accept(db, "direct", current.generation, reason), true);
    const report = { payload: { kind: "succeeded", value: "界".repeat(600) }, evidence: null, measurements: [] };
    assert(size(report) < 4096, "the late report itself fits the configured single-value limit");
    const observation = { id: uuid, attemptID: uuid, source: "execute", observedAt: max, result: report.payload,
      evidence: null, validationError: null, measurements: [], reported: report, validated: true, acceptedAsOutcome: false };
    const prior = JSON.parse(db.prepare("SELECT snapshot_json FROM actions WHERE id=?").get(first.id).snapshot_json);
    const late = { ...prior, revision: 2, latestObservation: observation };
    // This is a counterexample, not a proposed production write: preserving
    // both the original reason and a legal late observation exceeds the cap.
    transaction(db, () => db.prepare("UPDATE actions SET revision=?,snapshot_json=? WHERE id=?").run(late.revision, canonical(late), first.id));
    const after = size(envelope(capacityView(late, reason)));
    assert(after > limit); assert.equal(db.prepare("SELECT reason FROM cancel_receipts WHERE root_id='direct'").get().reason, reason);
    assert.equal(JSON.parse(db.prepare("SELECT snapshot_json FROM actions WHERE id=?").get(first.id).snapshot_json).latestObservation.id, uuid);
    return { scanRace: "stale CAS rejected", beforeBytes: current.highest, afterBytes: after, limit, reportBytes: size(report), originalReason: "retained", observation: "retained" };
  } finally { db.close(); }
}

const directory = mkdtempSync(join(tmpdir(), "harness-tree-budget-prototype-")), path = join(directory, "prototype.sqlite");
let db;
try {
  db = open(path); schema(db);
  db.exec("CREATE TABLE cancel_receipts(root_id TEXT PRIMARY KEY, reason TEXT); INSERT INTO runs VALUES('root','root','{}'); INSERT INTO tree_generation VALUES('root',0,1);");
  const initial = { id: "action", runID: "root", childRunID: "child", revision: 0, input: { original: true }, config: null, checkpoint: { revision: 0, value: null }, latestObservation: null };
  assert.equal(update(db, "root", initial, null, "new"), 1);
  const checkpoint = { ...initial, revision: 1, checkpoint: { revision: 1, value: "界" } };
  assert.equal(update(db, "root", checkpoint, 0, "checkpoint"), 2);
  const observed = { ...checkpoint, revision: 2, latestObservation: { id: "observation", source: "execute", evidence: "receipt" } };
  assert.equal(update(db, "root", observed, 1, "observation"), 3);
  const initialItems = db.prepare("SELECT * FROM budget_items ORDER BY projection").all();
  assert.equal(initialItems.length, 2); assert(initialItems.every(item => item.source_revision === 2));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM observations").get().n, 1);
  const reason = "界\n\"";
  for (const [index, actual] of projections(observed, reason).entries()) {
    const entry = calculate(observed)[index]; assert.equal(actual, entry.base + entry.copies * reasonBytes(reason));
  }
  const before = canonical({ action: db.prepare("SELECT * FROM actions").all(), budget: initialItems, generation: row(db, "root"), observations: db.prepare("SELECT * FROM observations").all() });
  assert.throws(() => update(db, "root", { ...observed, revision: 3, checkpoint: { revision: 2, value: "rollback" } }, 2, "checkpoint", "after-budget"), /injected/);
  assert.equal(canonical({ action: db.prepare("SELECT * FROM actions").all(), budget: db.prepare("SELECT * FROM budget_items ORDER BY projection").all(), generation: row(db, "root"), observations: db.prepare("SELECT * FROM observations").all() }), before);
  assert.throws(() => update(db, "root", { ...observed, revision: 3 }, 1, "checkpoint"));
  const raced = await scan(db, "root", reason, async () => { update(db, "root", { ...observed, revision: 3, checkpoint: { revision: 2, value: "new" } }, 2, "checkpoint"); });
  assert.equal(accept(db, "root", raced.generation, reason), false);
  const fresh = await scan(db, "root", reason); assert.equal(accept(db, "root", fresh.generation, reason), true);
  assert.equal(db.prepare("SELECT reason FROM cancel_receipts WHERE root_id='root'").get().reason, reason);
  db.close(); db = open(path);
  assert.equal(row(db, "root").generation, 5); assert.equal(db.prepare("SELECT reason FROM cancel_receipts WHERE root_id='root'").get().reason, reason);
  db.exec("INSERT INTO runs VALUES('large','large','{}'); INSERT INTO tree_generation VALUES('large',0,1);");
  let expectedMax = 0;
  for (let i = 0; i < 80; i++) {
    const item = { ...initial, id: `action-${String(i).padStart(3, "0")}`, runID: "large", input: "界".repeat(i) };
    update(db, "large", item, null, "new");
    expectedMax = Math.max(expectedMax, ...projections(item, reason));
  }
  let otherWorkRan = false; setImmediate(() => { otherWorkRan = true; });
  const paged = await scan(db, "large", reason);
  assert(paged.pages > 1); assert(otherWorkRan); assert.equal(paged.highest, expectedMax);
  db.exec("INSERT INTO runs VALUES('mutant','mutant','{}'); INSERT INTO tree_generation VALUES('mutant',0,1);");
  const mutant = { ...initial, id: "mutant-action", runID: "mutant" }; update(db, "mutant", mutant, null, "new");
  const unguarded = await scan(db, "mutant", reason);
  // Deliberately bypass every prototype update wrapper, on this isolated DB only.
  db.prepare("UPDATE actions SET revision=revision+1,snapshot_json=? WHERE id=?").run(canonical({ ...mutant, revision: 1, input: "mutated-without-index" }), mutant.id);
  assert.equal(accept(db, "mutant", unguarded.generation, reason), true, "without a generation update the stale scan is incorrectly accepted");
  // Upgrade a separate previous-schema file with missing Action and Run data.
  const legacyPath = join(directory, "legacy.sqlite"), legacy = open(legacyPath);
  legacy.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY,root_id TEXT,snapshot_json TEXT);
    CREATE TABLE actions(id TEXT PRIMARY KEY,run_id TEXT,revision INTEGER NOT NULL,snapshot_json TEXT);
    INSERT INTO runs VALUES('legacy','legacy','{"rootID":"legacy"}'); INSERT INTO runs VALUES('unscoped',NULL,NULL);
    INSERT INTO actions VALUES('legacy-action','legacy',0,NULL);`);
  const oldRuns = canonical(legacy.prepare("SELECT * FROM runs ORDER BY id").all());
  const oldActions = canonical(legacy.prepare("SELECT * FROM actions ORDER BY id").all());
  upgradeLegacy(legacy);
  assert.equal(canonical(legacy.prepare("SELECT * FROM runs ORDER BY id").all()), oldRuns);
  assert.equal(canonical(legacy.prepare("SELECT * FROM actions ORDER BY id").all()), oldActions);
  assert.equal(row(legacy, "legacy").complete, 0);
  assert.equal(legacy.prepare("SELECT COUNT(*) n FROM budget_items WHERE root_id='legacy'").get().n, 0);
  assert.deepEqual(legacy.prepare("SELECT kind,subject_id FROM migration_issues ORDER BY kind").all().map(item => ({ ...item })), [{ kind: "MISSING_SNAPSHOT", subject_id: "legacy-action" }, { kind: "UNSCOPED_RUN", subject_id: "unscoped" }]);
  await assert.rejects(scan(legacy, "legacy", "reason"));
  legacy.close();
  const reopenedLegacy = open(legacyPath);
  assert.equal(canonical(reopenedLegacy.prepare("SELECT * FROM actions ORDER BY id").all()), oldActions);
  assert.equal(row(reopenedLegacy, "legacy").complete, 0); reopenedLegacy.close();
  const trigger = await triggerExperiment(join(directory, "trigger.sqlite"));
  const direct = await directScanExperiment(join(directory, "direct.sqlite"));
  process.stdout.write(JSON.stringify({ newAction: "ok", checkpoint: "ok", observation: "ok", utf8AndEscapes: "ok", rollback: "ok", staleCAS: "rejected", retry: "ok", restart: "ok", missingLegacySnapshot: "incomplete", isolatedBypass: "stale scan incorrectly accepted", pagedItems: 160, pages: paged.pages, unrelatedEventLoopWork: otherWorkRan, finalGeneration: 5, projections: calculate(observed), trigger, direct }, null, 2) + "\n");
} finally { db?.close(); rmSync(directory, { recursive: true, force: true }); }
