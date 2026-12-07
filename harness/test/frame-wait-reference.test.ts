import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canonicalValueWitness, readFrameInput, SQLiteStore, waitFactWitness } from "../src/persistence/index.js";
import { copyJson, type AdvanceInput, type Fact } from "../src/contract/index.js";
import { batch, seed, write } from "./fixtures/storage.js";

test("frame wait references bind native input to the original wait, facts and Core receipt", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-frame-ref-"));
  const databasePath = join(directory, "db.sqlite"), store = new SQLiteStore(databasePath);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  seed(store);
  const outcome = { kind: "succeeded" as const, value: "界😀".repeat(25_000) };
  const fact: Fact = { id: "fact-1", actionID: "action-1", actionKey: "echo", outcome };
  store.commit(batch("fact", [
    write("INSERT INTO facts(id,run_id,action_id,outcome_json) VALUES(?,?,?,?)", [fact.id, "run-1", fact.actionID, { json: outcome }]),
    write("INSERT INTO waits(id,run_id,frame_id,action_keys_json,deadline_at,winner,wake_json) VALUES(?,?,?,?,?,?,?)", ["wait-1", "run-1", "frame-1", { json: ["echo"] }, null, null, null]),
  ]));
  const wake = { kind: "results" as const, waitID: "wait-1", facts: [fact] };
  const waitRequest = { encoding: "wait-fact-witness-v1", waitID: "wait-1", winner: "results", facts: [await waitFactWitness(fact)], pendingActionKeys: [] };
  store.commit({ ...batch("wait.resolve:wait-1:results", [
    write("UPDATE waits SET winner=?,wake_json=? WHERE id=? AND winner IS NULL", ["results", { json: waitRequest }, "wait-1"]),
  ]), kind: "wait.resolve", subjectID: "run-1", request: waitRequest, evidence: null, result: null, factSnapshot: [{ actionID: "action-1", factID: "fact-1" }] });
  const input: AdvanceInput = { frameID: "frame-2", run: { id: "run-1", rootID: "run-1", parentActionID: null,
    agent: { id: "agent", version: "1" }, input: null, config: null,
    limits: { maxDepth: 2, maxActions: 4, maxFrames: 4, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null } },
    continuation: { entry: "next", state: null }, wake };
  const operationID = "resume-original", proposal = { operationID, action: "resume", before: null, after: null };
  const inputRef = { encoding: "frame-wait-ref-v1", operationID, input: { ...input, wake: null }, waitID: wake.waitID, ...await canonicalValueWitness(input) };
  const writes = [
    write("INSERT INTO frames(id,run_id,number,input_json,state,input_encoding,input_operation_id) VALUES(?,?,?,?,?,?,?)", ["frame-2", "run-1", 2, { json: copyJson(inputRef) }, "open", "wait-ref-v1", operationID]),
    write("UPDATE waits SET resumed_frame_id=? WHERE id=? AND resumed_frame_id IS NULL", ["frame-2", "wait-1"]),
    write("INSERT INTO frame_facts(frame_id,fact_id,run_id) VALUES(?,?,?)", ["frame-2", fact.id, "run-1"]),
  ];
  const request = { proposal, frameID: "frame-2", inputRef, waitID: "wait-1" };
  assert.throws(() => store.commit({ ...batch(operationID, [...writes, write("UPDATE runs SET revision=9 WHERE id=?", ["missing"])]), kind: "core.resume", subjectID: "run-1", request: copyJson(request), evidence: proposal, result: null }));
  assert.equal(store.query("SELECT id FROM frames WHERE id=?", ["frame-2"]).length, 0);
  assert.equal(store.getCommit(operationID), null);
  store.commit({ ...batch(operationID, writes), kind: "core.resume", subjectID: "run-1", request: copyJson(request), evidence: proposal, result: null });
  const row = store.query("SELECT * FROM frames WHERE id=?", ["frame-2"])[0]!;
  assert.equal((row.input_json as string).includes(outcome.value), false);
  assert.deepEqual(await readFrameInput(store, row), input);
  await assert.rejects(readFrameInput(store, { ...row, input_encoding: undefined }));
  await assert.rejects(readFrameInput(store, { ...row, input_operation_id: "wrong-operation" }));
  await assert.rejects(readFrameInput(store, { ...row, input_json: JSON.stringify({ ...inputRef, digest: "0".repeat(64) }) }));
  await assert.rejects(readFrameInput(store, { ...row, run_id: "wrong-run" }));
  // Deliberate corruption is confined to this isolated temporary database.
  const raw = new DatabaseSync(databasePath);
  try {
    const hash = raw.prepare("SELECT request_hash FROM history WHERE operation_id=?").get(operationID)!.request_hash as string;
    raw.exec("DROP TRIGGER history_no_update");
    raw.prepare("UPDATE history SET request_hash=? WHERE operation_id=?").run("0".repeat(64), operationID);
    await assert.rejects(readFrameInput(store, row), /Core receipt/);
    raw.prepare("UPDATE history SET request_hash=? WHERE operation_id=?").run(hash, operationID);
    raw.exec("CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END");
    raw.exec("DROP TRIGGER facts_immutable");
    raw.prepare("UPDATE facts SET outcome_json=? WHERE id=?").run('{"kind":"succeeded","value":"forged"}', fact.id);
    await assert.rejects(readFrameInput(store, row), /fact digest changed/);
  } finally { raw.close(); }
});
