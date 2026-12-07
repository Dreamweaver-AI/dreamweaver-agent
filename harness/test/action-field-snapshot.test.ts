import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copyJson, type ActionView, type ActionObservation } from "../src/contract/index.js";
import { encodeActionSnapshot, readActionExecutionState, readActionSnapshot, readInlineActionSnapshot, SQLiteStore } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";

test("Action field snapshots preserve nonterminal, failed, cancelled and remote values across metadata updates and restart", async t => {
  const directory = mkdtempSync(join(tmpdir(), "action-fields-")), path = join(directory, "db.sqlite");
  let store = new SQLiteStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  store.commit(batch("run", [write("INSERT INTO runs(id,principal_id,snapshot_json) VALUES(?,?,?)", ["run", "alice", { json: null }])]));
  const large = "x".repeat(90_000), expected = new Map<string, ActionView>();
  for (const mode of ["nonterminal", "failed", "cancelled", "remote"] as const) {
    const original = { key: mode, kind: mode === "remote" ? "agent" as const : "capacity" as const,
      target: { id: "target", version: "1" }, input: null, config: null };
    const initial: ActionView = { id: mode, runID: "run", revision: 0, original, request: { ...original, policies: [] }, status: "accepted",
      latestAttempt: null, executionCount: 0, checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null,
      cancelRequested: false, cancellation: null, blocked: null, recheckRequested: false, remoteRunID: mode === "remote" ? "child" : null,
      latestObservation: null, createdAt: 1, updatedAt: 1, settledAt: null };
    store.commit(batch(`create:${mode}`, [write("INSERT INTO actions(id,run_id,action_key,request_json,snapshot_json) VALUES(?,?,?,?,?)",
      [mode, "run", mode, { json: copyJson(initial.request) }, { json: copyJson(initial) }])]));
    const result = mode === "failed" ? { kind: "failed" as const, error: { code: "EXTERNAL", message: "failed", details: { large } } }
      : { kind: "succeeded" as const, value: large };
    const observation: ActionObservation = { id: `observation:${mode}`, attemptID: null, source: mode === "remote" ? "remote" : "execute",
      observedAt: 2, result, evidence: { receipt: mode }, validationError: null, measurements: [],
      reported: copyJson({ payload: result, evidence: { receipt: mode }, measurements: [] }), validated: true, acceptedAsOutcome: mode === "failed" || mode === "remote" };
    const action: ActionView = { ...initial, revision: 1, updatedAt: 2, status: mode === "nonterminal" ? "running" : "settled",
      outcome: mode === "nonterminal" ? null : mode === "cancelled" ? { kind: "cancelled", reason: "stop" } : result,
      cancelRequested: mode === "cancelled", latestObservation: observation,
      outcomeObservationID: observation.acceptedAsOutcome ? observation.id : null, settledAt: mode === "nonterminal" ? null : 2 };
    const encoded = encodeActionSnapshot(action);
    assert(Buffer.byteLength(JSON.stringify(encoded)) < 2000);
    // Snapshot first tests that the FK is deferred until its immutable source exists.
    store.commit(batch(`observe:${mode}`, [
      write("UPDATE actions SET revision=?,snapshot_json=?,outcome_json=? WHERE id=? AND revision=?", [1, { json: encoded }, action.outcome ? { json: copyJson(action.outcome) } : null, mode, 0]),
      write("INSERT INTO action_observations(id,action_id,attempt_id,source,source_id,snapshot_json) VALUES(?,?,?,?,?,?)",
        [observation.id, mode, null, observation.source, mode, { json: copyJson(observation) }]),
    ]));
    let row = store.query("SELECT * FROM actions WHERE id=?", [mode])[0]!;
    assert.deepEqual(await readActionSnapshot(store, row), action);
    assert.deepEqual(readInlineActionSnapshot(store, row), action);
    const query = store.query.bind(store);
    const mock = t.mock.method(store, "query", (sql: string, params?: Parameters<SQLiteStore["query"]>[1]) => {
      assert(!/value_chunks|action_reports|SELECT \* FROM action_observations/.test(sql), "control must not hydrate a report");
      return query(sql, params);
    });
    const state = readActionExecutionState(store, row);
    const next = { ...state, revision: 2, checkpoint: { revision: 1, value: "checkpoint" } };
    const metadata = encodeActionSnapshot(next);
    mock.mock.restore();
    store.commit(batch(`metadata:${mode}`, [write("UPDATE actions SET revision=?,snapshot_json=? WHERE id=? AND revision=? AND snapshot_json=?",
      [2, { json: metadata }, mode, 1, row.snapshot_json as string])]));
    row = store.query("SELECT * FROM actions WHERE id=?", [mode])[0]!;
    assert(Buffer.byteLength(row.snapshot_json as string) < 2000);
    expected.set(mode, { ...action, revision: 2, checkpoint: next.checkpoint });
  }
  store.close(); store = new SQLiteStore(path);
  for (const [id, value] of expected) assert.deepEqual(await readActionSnapshot(store, store.query("SELECT * FROM actions WHERE id=?", [id])[0]!), value);
  const row = store.query("SELECT * FROM actions WHERE id='nonterminal'")[0]!;
  const broken = JSON.parse(row.snapshot_json as string); broken.revision++; broken.latestObservation.id = "missing";
  assert.throws(() => store.commit(batch("dangling", [write("UPDATE actions SET revision=?,snapshot_json=? WHERE id=? AND revision=?",
    [3, { json: broken }, "nonterminal", 2])])));
  assert.equal(store.query("SELECT revision FROM actions WHERE id='nonterminal'")[0]!.revision, 2);
});
