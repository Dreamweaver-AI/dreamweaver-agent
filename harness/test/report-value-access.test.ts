import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canonicalJson } from "../src/contract/index.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { actionReportValueReference, readActionReport, readActionReportForEvidence, reportOperationID, reportValueOwner, SQLiteStore, ValueStore } from "../src/persistence/index.js";

test("report operation identity hashes the original canonical bytes without whole encoding", () => {
  const action = "界".repeat(30_000), attempt = "attempt😀".repeat(8_000), phase = "execute";
  const expected = `action.report:${createHash("sha256").update(canonicalJson([action, attempt, phase])).digest("hex")}`;
  const release = setWholeJsonLimitForTest(65_536);
  try {
    assert.throws(() => canonicalJson([action, attempt, phase]), /Whole JSON encoding exceeds the test-only limit/);
    assert.equal(reportOperationID(action, attempt, phase), expected);
  } finally { release(); }
});

test("report reference reader preserves inline records and verifies published source and chunk integrity", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-report-value-")), path = join(directory, "db.sqlite");
  const store = new SQLiteStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const value = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "界".repeat(25_000) }, evidence: { source: "provider" }, measurements: [] } };
  const bytes = Buffer.from(canonicalJson(value)), actionID = "action", attemptID = "attempt", phase = "execute";
  const row = { id: "report", action_id: actionID, attempt_id: attemptID, phase, report_json: canonicalJson(value), report_value_id: null };
  assert.deepEqual(await readActionReport(store, row), value);
  assert.equal(actionReportValueReference(store, row), null);
  const { report_value_id: _omitted, ...incomplete } = row;
  assert.throws(() => actionReportValueReference(store, incomplete));
  assert.throws(() => actionReportValueReference(store, { ...row, report_json: "null" }));

  const ref = { id: "report-value", owner: reportValueOwner(store.domainID, actionID, attemptID, phase), encoding: "utf8-v1", length: bytes.length,
    digest: createHash("sha256").update(bytes).digest("hex") };
  const values = new ValueStore(store, bytes.length * 2);
  values.begin(ref);
  for (let offset = 0; offset < bytes.length; offset += 65_536) values.append(ref.id, ref.owner, offset, bytes.subarray(offset, offset + 65_536));
  await values.seal(ref.id, ref.owner);
  const referenced = { ...row, report_json: "null", report_value_id: ref.id };
  assert.throws(() => actionReportValueReference(store, referenced), "sealed content is not yet an authoritative report");
  store.commit({ operationID: reportOperationID(actionID, attemptID, phase), kind: "action.report_received", subjectID: actionID,
    request: { actionID, attemptID, phase, reportID: row.id, reportValue: ref }, writes: [], valuePublications: [ref], evidence: null, result: null });
  assert.deepEqual(actionReportValueReference(store, referenced), ref);
  assert.deepEqual(await readActionReport(store, referenced), value);
  store.freezeForRecovery();
  await assert.rejects(readActionReportForEvidence(store, referenced));
  store.recoverAuthority();
  await assert.rejects(readActionReport(store, referenced));
  assert.deepEqual(await readActionReportForEvidence(store, referenced), value);
  await assert.rejects(readActionReportForEvidence(store, { ...referenced, attempt_id: "other-attempt" }));
  store.finishRecovery();
  for (const mismatch of [{ id: "other-report" }, { action_id: "other-action" }, { attempt_id: "other-attempt" }, { phase: "reconcile" }, { report_value_id: "other-value" }]) {
    assert.throws(() => actionReportValueReference(store, { ...referenced, ...mismatch }));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("DROP TRIGGER value_chunk_no_update");
    const first = db.prepare("SELECT payload_blob FROM value_chunks WHERE value_id=? AND offset_bytes=0").get(ref.id)!.payload_blob as Uint8Array;
    const damaged = Buffer.from(first); damaged[0] = damaged[0]! ^ 1;
    db.prepare("UPDATE value_chunks SET payload_blob=? WHERE value_id=? AND offset_bytes=0").run(damaged, ref.id);
  } finally { db.close(); }
  await assert.rejects(readActionReport(store, referenced));
});
