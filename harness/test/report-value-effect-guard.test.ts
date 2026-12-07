import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startCoordinator } from "../src/bootstrap.js";
import { canonicalJson, type ActionObservation, type ActionView } from "../src/contract/index.js";
import { reconciledEffectGuard } from "../src/execution/action-effect.js";
import { SQLiteStore, ValueStore, readActionReport, reportOperationID, reportValueOwner } from "../src/persistence/index.js";
import { StaticAuthentication } from "../src/message/index.js";
import { batch, seed, write } from "./fixtures/storage.js";
import { nodeCredentials } from "./fixtures/node.js";

test("effect guard rechecks a published report reference and rejects changed proof or a late conflict", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-value-effect-"));
  const store = new SQLiteStore(join(directory, "db.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  seed(store);
  const actionID = "action-1", attemptID = "attempt", reportID = "report";
  store.commit(batch("attempt", [
    write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", ["incarnation", "node", "worker", "online", 100, 0, { json: {} }]),
    write("INSERT INTO business_attempts(id,action_id,number,epoch,node_id,worker_principal_id,incarnation,started_at) VALUES(?,?,?,?,?,?,?,?)", [attemptID, actionID, 1, 1, "node", "worker", "incarnation", 1]),
    write("INSERT INTO action_attempt_state(attempt_id,action_id,mode,recovering,stage,execute_dispatched,dispatch_request_id) VALUES(?,?,?,?,?,?,?)", [attemptID, actionID, "automatic-recovery", 0, "execute", 1, "dispatch"]),
  ]));
  const body = Buffer.from(canonicalJson({ kind: "report", value: { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] } }));
  const ref = { id: "report-value", owner: reportValueOwner(store.domainID, actionID, attemptID, "execute"), encoding: "utf8-v1", length: body.length, digest: createHash("sha256").update(body).digest("hex") };
  const values = new ValueStore(store, body.length * 2); values.begin(ref); values.append(ref.id, ref.owner, 0, body); await values.seal(ref.id, ref.owner);
  store.commit({ operationID: reportOperationID(actionID, attemptID, "execute"), kind: "action.report_received", subjectID: actionID,
    request: { actionID, attemptID, reportID, phase: "execute", reportValue: ref }, evidence: null, result: { stored: true }, valuePublications: [ref],
    writes: [write("INSERT INTO action_reports(id,action_id,attempt_id,phase,assignment_id,report_json,report_value_id,authority_json,received_at) VALUES(?,?,?,?,?,?,?,?,?)", [reportID, actionID, attemptID, "execute", attemptID, { json: null }, ref.id, null, 1])] });
  const action = { id: actionID, executionCount: 1, outcome: { kind: "cancelled" }, blocked: { code: "RECONCILIATION_REQUIRED", details: { reportID } }, latestObservation: null } as unknown as ActionView;
  const observation = { source: "operator", validated: true, validationError: null, result: { kind: "succeeded", value: "known" } } as unknown as ActionObservation;
  const guard = await reconciledEffectGuard(store, action, observation); assert(guard);
  store.commit(batch("valid-proof", [guard]));
  const corrupted = [...guard.params];
  const encoded = JSON.parse((corrupted[6] as string).slice(4)); encoded.digest = "0".repeat(64); corrupted[6] = `ref:${canonicalJson(encoded)}`;
  assert.throws(() => store.commit(batch("wrong-proof", [{ ...guard, params: corrupted }])));
  store.commit({ ...batch("late-conflict", []), kind: "action.report_conflict", subjectID: actionID });
  assert.throws(() => store.commit(batch("conflicted-proof", [guard])));
  const old = { kind: "diagnostic" as const, code: "CAPACITY_THROWN" as const, phase: "reconcile" as const };
  store.commit(batch("old-inline", [write("INSERT INTO action_reports(id,action_id,attempt_id,phase,assignment_id,report_json,authority_json,received_at) VALUES(?,?,?,?,?,?,?,?)", ["old-report", actionID, attemptID, "reconcile", attemptID, { json: old }, null, 2])]));
  const wrongRef = { ...ref, id: "other-value", owner: "other-owner" };
  values.begin(wrongRef); values.append(wrongRef.id, wrongRef.owner, 0, body); await values.seal(wrongRef.id, wrongRef.owner);
  store.commit({ ...batch("other-publication", []), valuePublications: [wrongRef] });
  store.close();
  const reopened = new SQLiteStore(join(directory, "db.sqlite"));
  try {
    const persisted = reopened.query("SELECT * FROM action_reports WHERE id=?", [reportID])[0]!;
    assert.deepEqual(await readActionReport(reopened, persisted), JSON.parse(body.toString()));
    const inline = reopened.query("SELECT * FROM action_reports WHERE id=?", ["old-report"])[0]!;
    assert.deepEqual(await readActionReport(reopened, inline), old);
  } finally { reopened.close(); }
  const corrupt = new DatabaseSync(join(directory, "db.sqlite"));
  const originalEpoch = corrupt.prepare("SELECT coordinator_epoch FROM domain WHERE singleton=1").get()!.coordinator_epoch;
  try {
    corrupt.exec("PRAGMA foreign_keys=OFF");
    corrupt.exec("DROP TRIGGER action_reports_immutable");
    corrupt.prepare("UPDATE action_reports SET report_value_id=? WHERE id=?").run(wrongRef.id, reportID);
    corrupt.exec("CREATE TRIGGER action_reports_immutable BEFORE UPDATE ON action_reports BEGIN SELECT RAISE(ABORT, 'immutable pending report'); END");
  } finally { corrupt.close(); }
  await assert.rejects(startCoordinator({ databasePath: join(directory, "db.sqlite"), authentication: new StaticAuthentication(nodeCredentials()) }),
    (error: unknown) => error instanceof Error && error.message === "Report value is unavailable or unbound");
  const observer = new DatabaseSync(join(directory, "db.sqlite"), { readOnly: true });
  try { assert.equal(observer.prepare("SELECT coordinator_epoch FROM domain WHERE singleton=1").get()!.coordinator_epoch, originalEpoch); }
  finally { observer.close(); }
});
