import { SQLiteStore, type CommitBatch, type SQLWrite } from "../../src/persistence/index.js";

export const write = (sql: string, params: SQLWrite["params"] = [], expectChanges = 1): SQLWrite => ({ sql, params, expectChanges });
export const batch = (operationID: string, writes: SQLWrite[]): CommitBatch => ({
  operationID, kind: "test.committed", subjectID: "run-1", request: { key: operationID }, writes,
  evidence: { boundary: "sqlite" }, result: { operationID },
});
export function seed(store: SQLiteStore): void {
  store.commit(batch("seed", [
    write("INSERT INTO runs (id, principal_id, snapshot_json) VALUES (?, ?, ?)", ["run-1", "alice", { json: null }]),
    write("INSERT INTO frames (id, run_id, number, input_json, state) VALUES (?, ?, ?, ?, ?)", ["frame-1", "run-1", 1, { json: { wake: "start" } }, "open"]),
    write("INSERT INTO actions (id, run_id, action_key, request_json, snapshot_json) VALUES (?, ?, ?, ?, ?)", ["action-1", "run-1", "echo", { json: { input: 1 } }, { json: { checkpoint: { revision: 0, value: null } } }]),
  ]));
}
export function atomicWrites(): SQLWrite[] {
  return [
    write("UPDATE runs SET revision=revision+1, frame_count=frame_count+1, snapshot_json=? WHERE id=? AND revision=? AND epoch=?", [{ json: { state: "suspended" } }, "run-1", 0, 0]),
    write("UPDATE actions SET outcome_json=?, revision=revision+1 WHERE id=? AND revision=?", [{ json: { kind: "succeeded", value: 1 } }, "action-1", 0]),
    write("INSERT INTO facts (id, run_id, action_id, outcome_json) VALUES (?, ?, ?, ?)", ["fact-1", "run-1", "action-1", { json: { kind: "succeeded", value: 1 } }]),
    write("INSERT INTO frame_facts (frame_id, fact_id, run_id) VALUES (?, ?, ?)", ["frame-1", "fact-1", "run-1"]),
    write("UPDATE frames SET state=? WHERE id=? AND state=?", ["committed", "frame-1", "open"]),
    write("INSERT INTO work_items (id,kind,subject_id,stage,available_at,payload_json) VALUES (?, ?, ?, ?, ?, ?)", ["work-1", "advance", "run-1", "ready", 1000, { json: null }]),
  ];
}
export function snapshot(store: SQLiteStore): unknown {
  return ["runs", "actions", "frames", "facts", "frame_facts", "work_items", "history"].map(table => store.query(`SELECT * FROM ${table}`));
}
