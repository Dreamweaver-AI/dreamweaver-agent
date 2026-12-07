import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canonicalJson, canonicalJsonChunks, harnessError, type ActionView, type Json, type RunView } from "../src/contract/index.js";
import { NodeService } from "../src/capacity/index.js";
import { ActionService } from "../src/execution/action.js";
import { BusinessLeaseService } from "../src/execution/lease.js";
import { SQLiteStore, ValueStore, ReportTransferBindings, readActionReport, reportValueOwner, verifyReportValue, verifyDiagnosticTransferForEvidence, resumeDirectDiagnosticRetirements, type CommitBatch, type VerifiedReport } from "../src/persistence/index.js";
import { CanonicalFragmentSender } from "../src/message/canonical-fragment-sender.js";
import { CanonicalReportStaging } from "../src/message/canonical-report-staging.js";
import { BoundReportTransfer } from "../src/message/bound-report-transfer.js";
import { BoundReportTransferClient } from "../src/message/bound-report-transfer-client.js";
import { startRPCServer, StaticAuthentication } from "../src/message/index.js";
import { ManualClock } from "./fixtures/control.js";
import { batch, write } from "./fixtures/storage.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { readActionSnapshot } from "../src/persistence/action-snapshot.js";
import { readCheckpointHistory, readCheckpointValue, retireCheckpointValues } from "../src/persistence/checkpoint-value.js";

function fixture(options: { executionCount?: number; maxValueBytes?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "harness-t09-action-")), clock = new ManualClock(1000);
  const store = new SQLiteStore(join(directory, "db.sqlite"), { clock });
  const run: RunView = { id: "run", rootID: "run", parentActionID: null, revision: 0, agent: { id: "agent", version: "1" }, input: null, config: null,
    lifecycle: "suspended", continuation: { entry: "next", state: null }, wait: { id: "wait", actionKeys: ["one"], deadlineAt: null, winner: null }, outcome: null,
    cancelRequested: false, cancellation: null, blocked: null, limits: { maxDepth: 1, maxActions: 2, maxFrames: 2, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null },
    rootActionCount: 1, frameCount: 1, createdAt: 1000, updatedAt: 1000, completedAt: null };
  const original = { key: "one", kind: "capacity" as const, target: { id: "echo", version: "1" }, input: "fixed", config: null };
  const action: ActionView = { id: "action", runID: run.id, revision: 0, original, request: { ...original, policies: [] }, status: "accepted", latestAttempt: null,
    executionCount: options.executionCount ?? 0, checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null, cancelRequested: false, cancellation: null, blocked: null,
    recheckRequested: false, remoteRunID: null, latestObservation: null, createdAt: 1000, updatedAt: 1000, settledAt: null };
  store.commit(batch("fixture", [
    write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", [run.id, "alice", 0, 1, { json: run as never }, { json: { state: "suspended" } }]),
    write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", [action.id, run.id, "one", 0, 0, { json: action.request as never }, null, { json: action as never }]),
    write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", ["work", "action", action.id, "accepted", 0, 1000, { json: null }, null]),
    write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", ["inc-a", "node-a", "worker-a", "online", 10000, 1000, { json: {} }]),
    write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", ["inc-b", "node-b", "worker-b", "online", 10000, 1000, { json: {} }]),
  ]));
  const leases = new BusinessLeaseService(store, { clock, ttlMs: 500 });
  const service = new ActionService(store, { clock, maxValueBytes: options.maxValueBytes ?? 100000, maxPayloadBytes: 1000000, canDispatchRun: () => true });
  function claim(node: "a" | "b", requestID: string, recheckOnly = false) {
    const grant = leases.claim({ kind: "action", subjectID: action.id, nodeID: `node-${node}`, workerPrincipalID: `worker-${node}`, incarnation: `inc-${node}`, claimRequestID: requestID });
    assert(grant);
    const prepared = service.prepareClaim(grant);
    if (recheckOnly) {
      // T15 owns public recheck creation; this internal fixture seeds its declared mode.
      const state = prepared.writes.find(item => item.sql.startsWith("INSERT INTO action_attempt_state"))!;
      state.params[2] = "recheck-only"; state.params[4] = "reconcile";
      const update = prepared.writes.find(item => item.sql.startsWith("UPDATE actions SET revision"))!;
      const value = update.params[1] as unknown as { json: ActionView };
      value.json.latestAttempt!.mode = "recheck-only";
      prepared.events = prepared.events.map(event => ({ ...event, data: { ...(event.data as Record<string, Json>), mode: "recheck-only", stage: "reconcile" } }));
    }
    store.commit({ ...batch(`prepared-${requestID}`, prepared.writes), events: prepared.events });
    return grant;
  }
  return { clock, store, leases, service, claim, databasePath: join(directory, "db.sqlite"), close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

async function oversizedV4(t: import("node:test").TestContext, mode: "current" | "replacement" | "terminal" | "unknown" = "current", viaLegacy = false) {
  const f = fixture({ maxValueBytes: 200 }); t.after(() => f.close());
  const grant = f.claim("a", `oversized-${mode}`), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: `intent-${mode}` });
  const providerDirectory = mkdtempSync(join(tmpdir(), "harness-overlimit-effect-")), provider = new ExternalEffectStore(join(providerDirectory, "provider.sqlite"));
  const effect = provider.apply("action", `effect-${mode}`);
  t.after(() => { provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
  f.store.commit(batch(`installed-${mode}`, [
    write("INSERT INTO definition_catalog(kind,id,version,registered_at) VALUES(?,?,?,?)", ["capacity", "echo", "1", 1000]),
    write("INSERT INTO node_definitions(incarnation,kind,id,version) VALUES(?,?,?,?)", ["inc-a", "capacity", "echo", "1"]),
  ]));
  let replacement = "";
  if (mode === "replacement") { f.clock.advance(500); replacement = f.claim("b", "replacement-owner").attemptID!; }
  if (mode === "terminal") {
    const row = f.store.query("SELECT * FROM actions WHERE id=?", ["action"])[0]!;
    const action = JSON.parse(row.snapshot_json as string), outcome = { kind: "failed", error: { code: "TERMINAL", message: "terminal", details: null } };
    f.store.commit(batch("terminal-before-report", [write("UPDATE actions SET revision=?,snapshot_json=?,outcome_json=? WHERE id=? AND revision=?",
      [Number(row.revision) + 1, { json: { ...action, revision: Number(row.revision) + 1, status: "settled", outcome, settledAt: 1000 } }, { json: outcome }, "action", row.revision as number]),
      write("UPDATE work_items SET stage=? WHERE id=? AND stage=?", ["done", "work", "running"])]));
  }
  if (mode === "unknown") {
    // Isolated fixture of an Attempt created before the limit column existed.
    const db = new (await import("node:sqlite")).DatabaseSync(f.databasePath);
    db.exec("DROP TRIGGER action_attempt_report_value_limit_immutable");
    db.prepare("UPDATE action_attempt_state SET report_value_limit=NULL WHERE attempt_id=?").run(attemptID);
    db.exec("CREATE TRIGGER action_attempt_report_value_limit_immutable BEFORE UPDATE OF report_value_limit ON action_attempt_state BEGIN SELECT RAISE(ABORT, 'immutable attempt report limit'); END"); db.close();
  }
  const nodes = new NodeService(f.store, { clock: f.clock }, () => {}, 200, () => true, undefined, f.service);
  const values = new ValueStore(f.store, 1_000_000), bindings = new ReportTransferBindings(f.store, values);
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "x".repeat(70_000) }, evidence: null, measurements: [] } };
  let loseAfterCommit = false;
  const transfer = new BoundReportTransfer(values, bindings, {
    prepare: (source, principal, assertWorker) => nodes.prepareReportTransferSource(source, principal, assertWorker),
    preparePublished: (source, principal, assertWorker) => nodes.preparePublishedReportTransferSource(source, principal, assertWorker),
    async publish(params, ref, proof, binding, principal, assertWorker) {
      const result = viaLegacy
        ? await f.service.recordReportValue({ grant: params.grant, actionID: params.actionID, attemptID: params.attemptID, assignmentID: params.assignmentID, phase: params.phase, report }, ref,
          () => nodes.prepareReportTransferSource(params, principal, assertWorker).businessAuthorized, binding)
        : await nodes.recordStagedReport(params, ref, proof, binding, principal, assertWorker);
      if (loseAfterCommit) { loseAfterCommit = false; throw harnessError("INTERNAL_ERROR", "injected lost acknowledgement", null, "uncertain"); }
      return result;
    },
  });
  const credential = { principalID: "worker-a", roles: ["worker" as const], operations: [], nodeIDs: ["node-a"], nodeOperations: ["report" as const], definitions: [] };
  const auth = new StaticAuthentication([{ token: "worker", grant: credential }]);
  const server = await startRPCServer({ reportStaging: new CanonicalReportStaging(values, 1_000_000), boundReportTransfer: transfer,
    authentication: auth, assertAuthority: () => f.store.assertAuthority(), authorizeStagedWorker: (node, incarnation) => {
      if (node !== undefined && node !== "node-a" || incarnation !== undefined && incarnation !== "inc-a") throw harnessError("FORBIDDEN", "Wrong worker");
    }, handle() { throw new Error("unexpected"); }, domainInfo: { domainID: f.store.domainID, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
      defaultLimits: { maxDepth: 1, maxActions: 2, maxFrames: 2, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096,
      maxValueBytes: 200, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 } });
  t.after(() => server.close());
  const transferID = `oversized-${mode}`;
  const sender = await CanonicalFragmentSender.create(canonicalJsonChunks(report), 1_000_000, transferID);
  const request = { protocolVersion: "harness/1", requestID: "original", binding: { domainID: f.store.domainID, principalID: "worker-a" }, method: "reportAction",
    params: { nodeID: "node-a", incarnation: "inc-a", actionID: "action", attemptID, assignmentID: attemptID, phase: "execute", grant, report: { kind: "report", value: null } } };
  const control = await CanonicalFragmentSender.create(canonicalJsonChunks({ request, transferID, length: sender.total, digest: sender.digest }), 1_000_000, transferID);
  const client = new BoundReportTransferClient(server.endpoint, () => "worker", "node-a", request.binding);
  const bind = async () => { for (let offset = 0; offset < control.total;) { const ack = await client.control(control, offset); offset = ack.nextOffset; } };
  const send = async (selected = sender) => { let last: Awaited<ReturnType<typeof client.report>> | undefined;
    for (let offset = 0; offset < selected.total;) { const final = offset + Math.min(65_536, selected.total - offset) === selected.total;
      last = await client.report(selected, offset, final ? { expiresAt: grant.expiresAt, observationOnly: false } : undefined); offset = last.nextOffset; }
    return last!; };
  return { f, grant, attemptID, replacement, values, bindings, auth, credential, provider, effect, sender, control, client, bind, send,
    loseAfterCommit() { loseAfterCommit = true; } };
}

test("v4 verified oversized report commits a finite block and replays after its bytes are collected", async t => {
  const x = await oversizedV4(t), before = x.f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json;
  await x.bind(); const ack = await x.send();
  assert.deepEqual(ack, { nextOffset: x.sender.total, stored: false, diagnostic: true });
  const action = JSON.parse(x.f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string);
  assert.notEqual(x.f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json, before);
  assert.equal(action.outcome, null); assert.equal(action.blocked.code, "RECONCILIATION_REQUIRED"); assert.equal(action.latestAttempt.id, x.attemptID);
  assert.equal(x.f.store.query("SELECT stage FROM work_items WHERE id='work'")[0]!.stage, "blocked");
  assert.equal(x.f.store.query("SELECT released FROM business_leases WHERE subject_id='action'")[0]!.released, 1);
  const receipt = x.f.store.query("SELECT * FROM report_transfer_diagnostics")[0]!, report = x.f.store.query("SELECT * FROM action_reports WHERE action_id='action'")[0]!;
  assert.equal(report.report_value_id, null); assert.equal(JSON.parse(report.report_json as string).digest, x.sender.digest);
  const diagnostic = JSON.parse(report.report_json as string);
  const payload = { kind: "succeeded", value: "x".repeat(70_000) }, value = { payload, evidence: null, measurements: [] };
  assert.equal(diagnostic.limit, 200); assert.equal(diagnostic.valueBytes, Buffer.byteLength(canonicalJson(value)));
  assert.equal(diagnostic.payloadBytes, Buffer.byteLength(canonicalJson(payload))); assert.equal(diagnostic.evidenceBytes, 4);
  assert.deepEqual(diagnostic.exceeded, ["value", "payload"]);
  assert.equal(receipt.digest_scope, "canonical-report-envelope-utf8-v1"); assert.equal(receipt.report_digest, x.sender.digest);
  assert.equal(x.f.store.query("SELECT count(*) n FROM value_manifests WHERE id=?", [receipt.report_value_id as string])[0]!.n, 0);
  assert.equal(x.f.store.query("SELECT reserved_bytes FROM value_capacity")[0]!.reserved_bytes, x.control.total);
  x.auth.replace([{ token: "worker", grant: { ...x.credential, principalID: "worker-impostor" } }]);
  await assert.rejects(x.bind());
  x.auth.replace([{ token: "worker", grant: x.credential }]);
  await x.bind();
  const wrong = { ...x.sender, fragment(offset: number) { const frame = x.sender.fragment(offset); const bytes = Uint8Array.from(frame.bytes); if (offset === 0) bytes[0] ^= 1; return { ...frame, bytes }; } };
  await x.client.report(wrong, 0);
  await assert.rejects(x.client.report(wrong, 65_536, { expiresAt: x.grant.expiresAt, observationOnly: false }));
  assert.deepEqual(await x.send(), { nextOffset: x.sender.total, stored: false, diagnostic: true });
  assert.equal(x.f.store.query("SELECT count(*) n FROM action_reports WHERE action_id='action'")[0]!.n, 1);
  assert.equal(x.f.store.query("SELECT count(*) n FROM history WHERE type='action.report_received' AND subject_id='action'")[0]!.n, 1);
  assert.deepEqual(x.provider.records().effects.map(item => ({ id: item.id, key: item.key })), [{ id: x.effect.id, key: "action" }]);
  assert.equal(x.provider.records().requests.length, 1);
});

test("v4 transfer through the legacy staged-value seam commits the same finite diagnostic", async t => {
  const x = await oversizedV4(t, "current", true); await x.bind();
  assert.deepEqual(await x.send(), { nextOffset: x.sender.total, stored: false, diagnostic: true });
  const diagnostic = JSON.parse(x.f.store.query("SELECT report_json FROM action_reports")[0]!.report_json as string);
  assert.equal(diagnostic.limit, 200); assert.deepEqual(diagnostic.exceeded, ["value", "payload"]);
  assert.equal(x.f.store.query("SELECT stage FROM work_items WHERE id='work'")[0]!.stage, "blocked");
  await x.bind(); assert.deepEqual(await x.send(), { nextOffset: x.sender.total, stored: false, diagnostic: true });
});

test("v4 diagnostic does not treat an internal eligibility failure as a late report", async t => {
  const x = await oversizedV4(t); await x.bind();
  const leases = (x.f.service as unknown as { leases: BusinessLeaseService }).leases;
  const assertLease = leases.assert.bind(leases); let fail = true;
  t.mock.method(leases, "assert", (grant: Parameters<BusinessLeaseService["assert"]>[0]) => { if (fail) throw harnessError("INTERNAL_ERROR", "injected eligibility read failure"); assertLease(grant); });
  await assert.rejects(x.send());
  assert.equal(x.f.store.query("SELECT count(*) n FROM report_transfer_diagnostics")[0]!.n, 0);
  assert.equal(x.f.store.query("SELECT stage FROM work_items WHERE id='work'")[0]!.stage, "running");
  fail = false; await x.bind();
  assert.deepEqual(await x.send(), { nextOffset: x.sender.total, stored: false, diagnostic: true });
});

test("v4 oversized report does not acknowledge an uncommitted diagnostic and recovers a lost acknowledgement", async t => {
  const x = await oversizedV4(t);
  const commit = x.f.store.commit.bind(x.f.store); let fail = true;
  t.mock.method(x.f.store, "commit", (batch: CommitBatch) => {
    if (fail && batch.kind === "action.report_received") { fail = false; throw harnessError("INTERNAL_ERROR", "injected before commit", null, "uncertain"); }
    return commit(batch);
  });
  await x.bind(); await assert.rejects(x.send());
  assert.equal(x.f.store.query("SELECT count(*) n FROM report_transfer_diagnostics")[0]!.n, 0);
  assert.equal(x.f.store.query("SELECT count(*) n FROM action_reports")[0]!.n, 0);
  assert.equal(x.f.store.query("SELECT stage FROM work_items WHERE id='work'")[0]!.stage, "running");
  assert.equal(x.f.store.query("SELECT count(*) n FROM value_manifests WHERE id LIKE 'report-v4:%'")[0]!.n, 1);
  x.loseAfterCommit(); await x.bind(); await assert.rejects(x.send());
  assert.equal(x.f.store.query("SELECT count(*) n FROM report_transfer_diagnostics")[0]!.n, 1);
  assert.equal(x.f.store.query("SELECT count(*) n FROM value_manifests WHERE id LIKE 'report-v4:%'")[0]!.n, 0);
  await x.bind(); assert.deepEqual(await x.send(), { nextOffset: x.sender.total, stored: false, diagnostic: true });
  assert.equal(x.f.store.query("SELECT count(*) n FROM action_reports")[0]!.n, 1);
  assert.equal(x.f.store.query("SELECT reserved_bytes FROM value_capacity")[0]!.reserved_bytes, x.control.total);
  assert.equal(x.provider.records().requests.length, 1);
});

test("v4 late oversized report cannot block a replacement Attempt or change a terminal Action", async t => {
  for (const mode of ["replacement", "terminal"] as const) await t.test(mode, async t => {
    const x = await oversizedV4(t, mode);
    const before = x.f.store.query("SELECT revision,snapshot_json,outcome_json FROM actions WHERE id='action'")[0]!;
    const work = x.f.store.query("SELECT stage FROM work_items WHERE id='work'")[0]!.stage;
    await x.bind(); assert.deepEqual(await x.send(), { nextOffset: x.sender.total, stored: false, diagnostic: true });
    assert.deepEqual(x.f.store.query("SELECT revision,snapshot_json,outcome_json FROM actions WHERE id='action'")[0], before);
    assert.equal(x.f.store.query("SELECT stage FROM work_items WHERE id='work'")[0]!.stage, work);
    assert.equal(x.f.store.query("SELECT authority_json FROM action_reports")[0]!.authority_json, null);
    assert.equal(x.f.store.query("SELECT count(*) n FROM history WHERE type='action.blocked'")[0]!.n, 0);
    if (mode === "replacement") assert.notEqual(x.replacement, x.attemptID);
    assert.equal(x.provider.records().requests.length, 1);
  });
});

test("v4 Attempt with unknown original limit remains deferred", async t => {
  const x = await oversizedV4(t, "unknown"); await x.bind();
  assert.deepEqual(await x.send(), { nextOffset: x.sender.total, stored: true });
  assert.equal(x.f.store.query("SELECT count(*) n FROM report_transfer_diagnostics")[0]!.n, 0);
  assert.equal(x.f.store.query("SELECT state FROM report_processing")[0]!.state, "deferred");
  assert.ok(x.f.store.query("SELECT report_value_id FROM action_reports")[0]!.report_value_id);
});

test("v4 diagnostic COMMIT unknown stays frozen until its independent evidence is checked", async t => {
  const x = await oversizedV4(t); await x.bind();
  const commit = x.f.store.commit.bind(x.f.store), exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false;
  t.mock.method(x.f.store, "commit", (batch: CommitBatch) => { if (!injected && batch.kind === "action.report_received") armed = true; try { return commit(batch); } finally { armed = false; } });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (armed && sql === "COMMIT") { armed = false; injected = true; exec.call(this, sql); throw new Error("committed response lost"); }
    return exec.call(this, sql);
  });
  await assert.rejects(x.send()); assert.equal(x.f.store.requiresRecovery, true);
  const pending = x.f.store.unresolvedCommit!; assert.equal(pending.kind, "action.report_received");
  x.f.store.recoverAuthority(); assert.equal(x.f.store.requiresRecovery, true);
  const forged = structuredClone(pending); (forged.request as Record<string, Json>).reportDigest = "0".repeat(64);
  assert.equal(await verifyDiagnosticTransferForEvidence(x.f.store, forged), false);
  assert.equal(x.f.store.requiresRecovery, true);
  assert.equal(await verifyDiagnosticTransferForEvidence(x.f.store, pending), true);
  x.f.store.finishRecovery(); await x.bind();
  assert.deepEqual(await x.send(), { nextOffset: x.sender.total, stored: false, diagnostic: true });
  assert.equal(x.f.store.query("SELECT count(*) n FROM action_reports")[0]!.n, 1);
});

test("staged report publishes with its source and retains its original identity on replay", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "staged"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "intent" });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "staged" }, evidence: null, measurements: [] } };
  const data = Buffer.from(canonicalJson(report));
  const ref = { id: "staged-value", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const values = new ValueStore(f.store, 100000); values.begin(ref);
  values.append(ref.id, ref.owner, 0, data.subarray(0, 5)); values.append(ref.id, ref.owner, 5, data.subarray(5)); await values.seal(ref.id, ref.owner);
  const input = { grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute" as const, report };
  const guards = f.service.prepareReportTransferSource(input);
  f.store.commit(batch("report-source-guard", guards));
  assert.throws(() => f.service.prepareReportTransferSource({ ...input, grant: { ...grant, incarnation: "inc-b" } }));
  const wrongGuard = { ...guards[0]!, params: [...guards[0]!.params] }; wrongGuard.params[2] = "other-attempt";
  assert.throws(() => f.store.commit(batch("wrong-source-guard", [wrongGuard])));
  await assert.rejects(f.service.recordReportValue(input, { ...ref, owner: "other" }, () => true));
  await assert.rejects(f.service.recordReportValue({ ...input, report: { ...report, value: { changed: true } } }, ref, () => true));
  assert.deepEqual(await f.service.recordReportValue(input, ref, () => true), { stored: true });
  assert.deepEqual(await f.service.recordReportValue(input, ref, () => true), { stored: true });
  const rows = f.store.query("SELECT * FROM action_reports WHERE action_id=?", ["action"]); assert.equal(rows.length, 1);
  assert.deepEqual(await readActionReport(f.store, rows[0]!), report);
  assert.equal(f.store.query("SELECT COUNT(*) n FROM history WHERE type='action.report_received' AND subject_id=?", ["action"])[0]!.n, 1);
});

test("worker-verified staged report publishes its original bytes without receiving the report object", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "worker-verified"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "worker-intent" });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "界😀".repeat(10_000) }, evidence: null, measurements: [] } };
  const data = Buffer.from(canonicalJson(report));
  const ref = { id: "worker-report", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const values = new ValueStore(f.store, 200_000); values.begin(ref);
  for (let offset = 0; offset < data.length; offset += 65_536) values.append(ref.id, ref.owner, offset, data.subarray(offset, offset + 65_536));
  await values.seal(ref.id, ref.owner);
  const proof = await verifyReportValue(f.store, ref), source = { grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute" as const };
  await assert.rejects(f.service.recordVerifiedReportValue(source, ref, {} as VerifiedReport, () => true));
  await assert.rejects(f.service.recordVerifiedReportValue(source, { ...ref, digest: "0".repeat(64) }, proof, () => true));
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_reports")[0]!.n, 0);
  assert.deepEqual(await f.service.recordVerifiedReportValue(source, ref, proof, () => true), { stored: true });
  assert.deepEqual(await f.service.recordVerifiedReportValue(source, ref, proof, () => true), { stored: true });
  const row = f.store.query("SELECT * FROM action_reports WHERE action_id=?", ["action"])[0]!;
  assert.equal(row.report_value_id, ref.id); assert.deepEqual(await readActionReport(f.store, row), report);
  assert.equal(f.store.query("SELECT COUNT(*) n FROM history WHERE type='action.report_received'")[0]!.n, 1);
});

test("worker-verified report still enforces the original Attempt byte limit", async t => {
  const f = fixture({ maxValueBytes: 200 }); t.after(() => f.close());
  const grant = f.claim("a", "worker-limit"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "worker-limit-intent" });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "界".repeat(100) }, evidence: null, measurements: [] } };
  const data = Buffer.from(canonicalJson(report));
  const ref = { id: "worker-large", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const values = new ValueStore(f.store, 10_000); values.begin(ref); values.append(ref.id, ref.owner, 0, data); await values.seal(ref.id, ref.owner);
  const proof = await verifyReportValue(f.store, ref);
  assert.deepEqual(await f.service.recordVerifiedReportValue({ grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute" }, ref, proof, () => true), { stored: false, diagnostic: true });
  assert.equal(f.store.query("SELECT count(*) n FROM value_manifests WHERE id=?", [ref.id])[0]!.n, 0);
  const row = f.store.query("SELECT * FROM action_reports")[0]!;
  assert.equal(row.report_value_id, null); assert.equal(JSON.parse(row.report_json as string).code, "RESULT_CONTRACT_VIOLATION");
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE id='work'")[0]!.stage, "blocked");
});

for (const variant of ["value", "verified"] as const) test(`direct ${variant} oversized report rechecks actual bytes and retains its source receipt`, async t => {
  const f = fixture({ maxValueBytes: 200 }); t.after(() => f.close());
  const grant = f.claim("a", `direct-${variant}`), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: `intent-${variant}` });
  const source = { grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute" as const };
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "x".repeat(500) }, evidence: null, measurements: [] } };
  const values = new ValueStore(f.store, 100_000);
  const stage = async (id: string, value = report) => { const bytes = Buffer.from(canonicalJson(value));
    const ref = { id, owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") };
    values.begin(ref); values.append(ref.id, ref.owner, 0, bytes); await values.seal(ref.id, ref.owner); return ref; };
  const deliver = async (ref: Awaited<ReturnType<typeof stage>>) => variant === "value"
    ? f.service.recordReportValue({ ...source, report }, ref, () => true)
    : f.service.recordVerifiedReportValue(source, ref, await verifyReportValue(f.store, ref), () => true);
  const first = await stage(`direct-${variant}-first`);
  assert.deepEqual(await deliver(first), { stored: false, diagnostic: true });
  assert.equal(f.store.query("SELECT count(*) n FROM value_manifests WHERE id=?", [first.id])[0]!.n, 0);
  const forged = await stage(`direct-${variant}-forged`, { ...report, value: { ...report.value, payload: { ...report.value.payload, value: "y".repeat(500) } } });
  await assert.rejects(deliver(forged));
  const replay = await stage(`direct-${variant}-replay`);
  assert.deepEqual(await deliver(replay), { stored: false, diagnostic: true });
  assert.equal(f.store.query("SELECT count(*) n FROM value_manifests WHERE id=?", [replay.id])[0]!.n, 0);
  assert.equal(f.store.query("SELECT count(*) n FROM report_direct_diagnostics")[0]!.n, 1);
  assert.equal(f.store.query("SELECT count(*) n FROM action_reports")[0]!.n, 1);
});

test("direct oversized diagnostic keeps bytes on uncertain COMMIT until recovery proves its receipt", async t => {
  const f = fixture({ maxValueBytes: 200 }); t.after(() => f.close());
  const grant = f.claim("a", "direct-unknown"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "direct-unknown-intent" });
  const source = { grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute" as const };
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "x".repeat(500) }, evidence: null, measurements: [] } };
  const bytes = Buffer.from(canonicalJson(report)), ref = { id: "direct-unknown-value", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") };
  const values = new ValueStore(f.store, 100_000); values.begin(ref); values.append(ref.id, ref.owner, 0, bytes); await values.seal(ref.id, ref.owner);
  const commit = f.store.commit.bind(f.store), exec = DatabaseSync.prototype.exec; let armed = false, injected = false;
  t.mock.method(f.store, "commit", (batch: CommitBatch) => { if (!injected && batch.kind === "action.report_received") armed = true; try { return commit(batch); } finally { armed = false; } });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (armed && sql === "COMMIT") { armed = false; injected = true; exec.call(this, sql); throw new Error("injected unknown commit"); }
    return exec.call(this, sql);
  });
  await assert.rejects(f.service.recordReportValue({ ...source, report }, ref, () => true));
  assert.equal(f.store.requiresRecovery, true); const pending = f.store.unresolvedCommit!;
  f.store.recoverAuthority(); assert.equal(f.store.query("SELECT state FROM value_manifests WHERE id=?", [ref.id])[0]!.state, "deleting");
  const forged = structuredClone(pending); (forged.request as Record<string, Json>).reportDigest = "0".repeat(64);
  assert.equal(await verifyDiagnosticTransferForEvidence(f.store, forged), false); assert.equal(f.store.requiresRecovery, true);
  assert.equal(await verifyDiagnosticTransferForEvidence(f.store, pending), true); f.store.finishRecovery();
  await resumeDirectDiagnosticRetirements(f.store, values);
  assert.equal(f.store.query("SELECT count(*) n FROM value_manifests WHERE id=?", [ref.id])[0]!.n, 0);
  assert.equal(f.store.query("SELECT count(*) n FROM report_direct_diagnostics")[0]!.n, 1);
});

test("worker-verified report rechecks authority before publication and retains late reports only as observations", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "worker-late"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "worker-late-intent" });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "late" }, evidence: null, measurements: [] } };
  const data = Buffer.from(canonicalJson(report));
  const ref = { id: "worker-late", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const values = new ValueStore(f.store, 10_000); values.begin(ref); values.append(ref.id, ref.owner, 0, data); await values.seal(ref.id, ref.owner);
  const proof = await verifyReportValue(f.store, ref), source = { grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute" as const };
  let checks = 0;
  await assert.rejects(f.service.recordVerifiedReportValue(source, ref, proof, () => {
    if (++checks === 2) throw harnessError("FORBIDDEN", "worker permission revoked");
    return true;
  }));
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_reports")[0]!.n, 0);
  assert.equal(values.status(ref.id, ref.owner).state, "sealed");
  checks = 0;
  assert.deepEqual(await f.service.recordVerifiedReportValue(source, ref, proof, () => { if (++checks === 2) f.clock.advance(500); return true; }), { stored: true });
  assert.equal(f.store.query("SELECT authority_json FROM action_reports WHERE action_id=?", ["action"])[0]!.authority_json, null);
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE id=?", ["work"])[0]!.stage, "running");
});

test("staged report reauthorizes after verification and stores a late source without authority", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "late-staged"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "intent" });
  const report = { kind: "report" as const, value: { payload: { kind: "failed", error: { code: "LATE", message: "late", details: null } }, evidence: null, measurements: [] } };
  const data = Buffer.from(canonicalJson(report));
  const ref = { id: "late-value", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const values = new ValueStore(f.store, 100000); values.begin(ref); values.append(ref.id, ref.owner, 0, data); await values.seal(ref.id, ref.owner);
  let revokedChecks = 0;
  await assert.rejects(f.service.recordReportValue({ grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute", report }, ref, () => {
    if (++revokedChecks === 2) throw harnessError("FORBIDDEN", "worker permission revoked");
    return true;
  }));
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", ["action"])[0]!.n, 0);
  assert.equal(values.status(ref.id, ref.owner).state, "sealed");
  let checks = 0;
  const result = await f.service.recordReportValue({ grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute", report }, ref, () => { checks++; if (checks === 2) f.clock.advance(500); return true; });
  assert.deepEqual(result, { stored: true }); assert(checks >= 2, "authorization must be rechecked after verification");
  assert.equal(f.store.query("SELECT authority_json FROM action_reports WHERE action_id=?", ["action"])[0]!.authority_json, null);
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE id=?", ["work"])[0]!.stage, "running");
});

for (const mode of ["renewed", "expired", "replaced", "late-at-admission", "forged-expiry"] as const) test(`ordinary report staging follows only an admitted live lease / ${mode}`, async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", `staging-${mode}`), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "intent" });
  f.store.commit(batch("installed", [
    write("INSERT INTO definition_catalog(kind,id,version,registered_at) VALUES(?,?,?,?)", ["capacity", "echo", "1", 1000]),
    write("INSERT INTO node_definitions(incarnation,kind,id,version) VALUES(?,?,?,?)", ["inc-a", "capacity", "echo", "1"]),
  ]));
  if (mode === "late-at-admission") {
    f.clock.advance(400); f.leases.renew({ ...grant, renewRequestID: "before-admission" }); f.clock.advance(200);
  }
  const commit = f.store.commit.bind(f.store); let staged = false;
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    const result = commit(input);
    if (!staged && input.kind === "value.append") {
      staged = true;
      if (mode === "renewed" || mode === "forged-expiry") {
        f.clock.advance(400); f.leases.renew({ ...grant, renewRequestID: "during-staging" }); f.clock.advance(200);
      } else if (mode !== "late-at-admission") {
        f.clock.advance(500);
        if (mode === "replaced") f.claim("b", "replacement");
      }
    }
    return result;
  });
  const nodes = new NodeService(f.store, { clock: f.clock }, () => {}, 100000, () => true, f.leases, f.service);
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "x".repeat(20_000) }, evidence: null, measurements: [] } };
  const result = await nodes.handle({ protocolVersion: "harness/1", requestID: "report", binding: { domainID: f.store.domainID, principalID: "worker-a" }, method: "reportAction",
    params: { nodeID: "node-a", incarnation: "inc-a", grant: mode === "forged-expiry" ? { ...grant, expiresAt: Number.MAX_SAFE_INTEGER } : grant,
      actionID: "action", attemptID, assignmentID: attemptID, phase: "execute", report } }, "worker-a");
  assert.equal(staged, true); assert.deepEqual(result, { stored: true });
  const row = f.store.query("SELECT * FROM action_reports WHERE action_id=?", ["action"])[0]!;
  assert.equal(row.attempt_id, attemptID);
  assert.equal(row.authority_json !== null, mode === "renewed");
  assert.deepEqual(await readActionReport(f.store, row), report);
});

test("staged report uncertain acknowledgement replays the original publication", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "uncertain-staged"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "intent" });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] } };
  const data = Buffer.from(canonicalJson(report));
  const ref = { id: "uncertain-value", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const values = new ValueStore(f.store, 100000); values.begin(ref); values.append(ref.id, ref.owner, 0, data); await values.seal(ref.id, ref.owner);
  const commit = f.store.commit.bind(f.store); let injected = false;
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    const result = commit(input);
    if (!injected && input.kind === "action.report_received") { injected = true; throw harnessError("INTERNAL_ERROR", "lost acknowledgement", { operationID: input.operationID }, "uncertain"); }
    return result;
  });
  const input = { grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute" as const, report };
  await assert.rejects(f.service.recordReportValue(input, ref, () => true), error => (error as { info?: { disposition?: string } }).info?.disposition === "uncertain");
  assert.deepEqual(await f.service.recordReportValue(input, ref, () => true), { stored: true });
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", ["action"])[0]!.n, 1);
  assert.equal(f.store.query("SELECT COUNT(*) n FROM value_references WHERE value_id=?", [ref.id])[0]!.n, 1);
});

test("bound report transfer and report receipt publish in the same transaction", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "bound-staged"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "intent" });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "done" }, evidence: null, measurements: [] } };
  const data = Buffer.from(canonicalJson(report)), controlData = Buffer.from("{}");
  const ref = { id: "bound-value", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const control = { id: "bound-control", owner: "control-owner", encoding: "utf8-v1", length: controlData.length, digest: createHash("sha256").update(controlData).digest("hex") };
  const transfer = { id: "1".repeat(64), sourceDigest: "2".repeat(64), workerDigest: "3".repeat(64) };
  const values = new ValueStore(f.store, 100000); values.begin(control); values.append(control.id, control.owner, 0, controlData); await values.seal(control.id, control.owner);
  const bindings = new ReportTransferBindings(f.store, values);
  const input = { grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute" as const, report };
  bindings.bind({ ...transfer, control, report: ref }, f.service.prepareReportTransferSource(input));
  values.append(ref.id, ref.owner, 0, data, [bindings.chunkGuard(transfer.id, ref.id, transfer.sourceDigest, transfer.workerDigest)]); await values.seal(ref.id, ref.owner);
  await assert.rejects(f.service.recordReportValue(input, ref, () => true, { ...transfer, workerDigest: "4".repeat(64) }));
  assert.equal(values.status(ref.id, ref.owner).state, "sealed");
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", ["action"])[0]!.n, 0);
  assert.equal(f.store.query("SELECT state FROM report_transfer_bindings WHERE id=?", [transfer.id])[0]!.state, "active");
  assert.deepEqual(await f.service.recordReportValue(input, ref, () => true, transfer), { stored: true });
  assert.equal(f.store.query("SELECT state FROM report_transfer_bindings WHERE id=?", [transfer.id])[0]!.state, "published");
  assert.deepEqual(await f.service.recordReportValue(input, ref, () => true, transfer), { stored: true });
  await assert.rejects(f.service.recordReportValue(input, ref, () => true, { ...transfer, workerDigest: "4".repeat(64) }));
  assert.equal(f.store.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", ["action"])[0]!.n, 1);
  assert.equal(f.store.query("SELECT COUNT(*) n FROM history WHERE type='action.report_conflict' AND subject_id=?", ["action"])[0]!.n, 0);
});

test("staged report losing the lease at commit remains an observation for the original Attempt", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "racing-report"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "intent" });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "late" }, evidence: null, measurements: [] } };
  const data = Buffer.from(canonicalJson(report)), ref = { id: "racing-value", owner: reportValueOwner(f.store.domainID, "action", attemptID, "execute"), encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  const values = new ValueStore(f.store, 100000); values.begin(ref); values.append(ref.id, ref.owner, 0, data); await values.seal(ref.id, ref.owner);
  const originalCommit = f.store.commit.bind(f.store); let injected = false, replacement = "", snapshot: unknown, work: unknown;
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (input.kind === "action.report_received" && !injected) {
      injected = true; f.clock.advance(500); replacement = f.claim("b", "new-owner").attemptID!;
      snapshot = f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json;
      work = f.store.query("SELECT * FROM work_items WHERE id=?", ["work"])[0];
    }
    return originalCommit(input);
  });
  assert.deepEqual(await f.service.recordReportValue({ grant, actionID: "action", attemptID, assignmentID: attemptID, phase: "execute", report }, ref, () => true), { stored: true });
  assert(injected); assert.notEqual(replacement, attemptID);
  const row = f.store.query("SELECT * FROM action_reports WHERE action_id=?", ["action"])[0]!;
  assert.equal(row.attempt_id, attemptID); assert.equal(row.authority_json, null);
  assert.deepEqual(await readActionReport(f.store, row), report);
  assert.equal(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json, snapshot);
  assert.deepEqual(f.store.query("SELECT * FROM work_items WHERE id=?", ["work"])[0], work);
});

test("private HTTP transfer with real Action and Node services preserves a revoked late report as observation", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "real-http"), attemptID = grant.attemptID!;
  f.service.dispatch({ grant, actionID: "action", attemptID, dispatchRequestID: "intent" });
  f.store.commit(batch("installed-capacity", [
    write("INSERT INTO definition_catalog(kind,id,version,registered_at) VALUES(?,?,?,?)", ["capacity", "echo", "1", 1000]),
    write("INSERT INTO node_definitions(incarnation,kind,id,version) VALUES(?,?,?,?)", ["inc-a", "capacity", "echo", "1"]),
  ]));
  let revoked = false;
  const nodes = new NodeService(f.store, { clock: f.clock }, () => { if (revoked) throw harnessError("FORBIDDEN", "Capacity grant revoked"); }, 100000, () => true, undefined, f.service);
  const values = new ValueStore(f.store, 1000000), bindings = new ReportTransferBindings(f.store, values);
  const transfer = new BoundReportTransfer(values, bindings, {
    prepare: (source, principal, assertWorker) => nodes.prepareReportTransferSource(source, principal, assertWorker),
    preparePublished: (source, principal, assertWorker) => nodes.preparePublishedReportTransferSource(source, principal, assertWorker),
    publish: (params, ref, proof, binding, principal, assertWorker) => nodes.recordStagedReport(params, ref, proof, binding, principal, assertWorker),
  });
  const auth = new StaticAuthentication([{ token: "worker", grant: { principalID: "worker-a", roles: ["worker"], operations: [], nodeIDs: ["node-a"], nodeOperations: ["report"], definitions: [] } }]);
  const server = await startRPCServer({ reportStaging: new CanonicalReportStaging(values, 1000000), boundReportTransfer: transfer,
    authentication: auth, assertAuthority: () => f.store.assertAuthority(), authorizeStagedWorker: (node, incarnation) => {
      if (node !== undefined && node !== "node-a" || incarnation !== undefined && incarnation !== "inc-a") throw harnessError("FORBIDDEN", "Wrong worker");
    }, handle() { throw new Error("unexpected"); }, domainInfo: { domainID: f.store.domainID, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
      defaultLimits: { maxDepth: 1, maxActions: 2, maxFrames: 2, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096,
      maxValueBytes: 100000, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 } });
  t.after(() => server.close());
  const report = { kind: "report", value: { payload: { kind: "succeeded", value: "x".repeat(70000) }, evidence: null, measurements: [] } }, transferID = "real-source";
  const sender = await CanonicalFragmentSender.create(canonicalJsonChunks(report), 1000000, transferID);
  const request = { protocolVersion: "harness/1", requestID: "original", binding: { domainID: f.store.domainID, principalID: "worker-a" }, method: "reportAction",
    params: { nodeID: "node-a", incarnation: "inc-a", actionID: "action", attemptID, assignmentID: attemptID, phase: "execute", grant, report: { kind: "report", value: null } } };
  const control = await CanonicalFragmentSender.create(canonicalJsonChunks({ request, transferID, length: sender.total, digest: sender.digest }), 1000000, transferID);
  const post = (route: string, part: ReturnType<CanonicalFragmentSender["fragment"]>, final = false) => fetch(`${server.endpoint}${route}`, { method: "POST", headers: {
    authorization: "Bearer worker", "content-type": "application/octet-stream", "harness-fragment-version": "4", "harness-node-hash": createHash("sha256").update(JSON.stringify("node-a")).digest("hex"),
    "harness-transfer-id": transferID, "harness-fragment-offset": String(part.offset), "harness-fragment-total": String(part.total), "harness-fragment-sha256": part.digest,
    ...(final ? { "harness-node-report-expires-at": String(grant.expiresAt), "harness-node-report-observation-only": "0" } : {}),
  }, body: Uint8Array.from(part.bytes) });
  assert.equal((await post("/v4/report-control-fragment", control.fragment(0))).status, 200);
  assert.equal((await post("/v4/bound-report-fragment", sender.fragment(0))).status, 200);
  revoked = true; f.clock.advance(500);
  const finalResponse = await post("/v4/bound-report-fragment", sender.fragment(65536), true);
  assert.equal(finalResponse.status, 200, await finalResponse.text());
  const row = f.store.query("SELECT * FROM action_reports WHERE action_id=?", ["action"])[0]!;
  assert.equal(row.attempt_id, attemptID); assert.equal(row.authority_json, null);
  assert.deepEqual(await readActionReport(f.store, row), report);
  assert.equal(f.store.query("SELECT state FROM report_transfer_bindings")[0]!.state, "published");
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE id=?", ["work"])[0]!.stage, "running");
  f.store.commit(batch("phase-after-report", [write("UPDATE action_attempt_state SET stage=? WHERE attempt_id=? AND stage=?", ["reconcile", attemptID, "execute"])]));
  assert.equal((await post("/v4/report-control-fragment", control.fragment(0))).status, 200);
  assert.equal((await post("/v4/bound-report-fragment", sender.fragment(65536), true)).status, 200);
  assert.equal(f.store.query("SELECT COUNT(*) n FROM history WHERE type='action.report_received' AND subject_id=?", ["action"])[0]!.n, 1);
});

test("T09 recheck-only Attempt cannot upgrade a retryable suggestion into execute", t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "recheck", true);
  assert.throws(() => f.service.dispatch({ grant, actionID: "action", attemptID: grant.attemptID!, dispatchRequestID: "forbidden" }));
  const row = f.store.query("SELECT mode,stage,execute_dispatched FROM action_attempt_state WHERE attempt_id=?", [grant.attemptID!])[0]!;
  assert.equal(row.mode, "recheck-only"); assert.equal(row.stage, "reconcile"); assert.equal(row.execute_dispatched, 0);
  assert.equal(f.store.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["attempt.execute_dispatched", "action"]).length, 0);
});

test("T09 exhausted execution budget blocks atomically without creating an execute intent", t => {
  const f = fixture({ executionCount: 2 }); t.after(() => f.close());
  const grant = f.claim("a", "first");
  const request = { grant, actionID: "action", attemptID: grant.attemptID!, dispatchRequestID: "over-budget" };
  const isLimit = (error: unknown) => (error as { info?: { code?: string } }).info?.code === "LIMIT_EXCEEDED";
  assert.throws(() => f.service.dispatch(request), isLimit);
  assert.throws(() => f.service.dispatch(request), isLimit);
  const action = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string);
  assert.equal(action.blocked.code, "LIMIT_EXCEEDED"); assert.equal(action.executionCount, 2);
  assert.equal(f.store.query("SELECT execute_dispatched FROM action_attempt_state WHERE attempt_id=?", [grant.attemptID!])[0]!.execute_dispatched, 0);
  assert.equal(f.store.query("SELECT stage FROM work_items WHERE id=?", ["work"])[0]!.stage, "blocked");
  assert.equal(f.store.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["attempt.execute_dispatched", "action"]).length, 0);
});

for (const extra of [0, 1]) {
  test(`T09 ${extra ? "oversized" : "exact-limit"} full report is ${extra ? "diagnosed without settlement" : "preserved"}`, t => {
    const limit = 256, f = fixture({ maxValueBytes: limit }); t.after(() => f.close());
    const grant = f.claim("a", "first");
    f.service.dispatch({ grant, actionID: "action", attemptID: grant.attemptID!, dispatchRequestID: "intent" });
    const base = { payload: { kind: "succeeded", value: "" }, evidence: null, measurements: [] };
    const length = limit - Buffer.byteLength(canonicalJson(base), "utf8") + extra;
    const value = { ...base, payload: { ...base.payload, value: "x".repeat(length) } };
    assert.equal(Buffer.byteLength(canonicalJson(value), "utf8"), limit + extra);
    f.service.recordReport({ grant, actionID: "action", attemptID: grant.attemptID!, phase: "execute", assignmentID: grant.attemptID!, report: { kind: "report", value } });
    const stored = JSON.parse(f.store.query("SELECT report_json FROM action_reports WHERE action_id=?", ["action"])[0]!.report_json as string);
    if (extra) assert.deepEqual(stored, { kind: "diagnostic", code: "RESULT_CONTRACT_VIOLATION", phase: "execute" });
    else assert.deepEqual(stored, { kind: "report", value });
    const action = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string);
    assert.equal(action.outcome, null); assert.equal(action.executionCount, 1);
  });
}

test("T09 a stale Attempt's late report is stored without changing the new owner's work or outcome", t => {
  const f = fixture(); t.after(() => f.close());
  const old = f.claim("a", "first");
  f.service.dispatch({ grant: old, actionID: "action", attemptID: old.attemptID!, dispatchRequestID: "intent" });
  f.clock.advance(500);
  const current = f.claim("b", "replacement");
  const before = f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json;
  const work = f.store.query("SELECT * FROM work_items WHERE id=?", ["work"])[0]!;
  f.service.recordReport({ grant: old, actionID: "action", attemptID: old.attemptID!, phase: "execute", assignmentID: old.attemptID!, report: { kind: "report", value: { payload: { kind: "succeeded", value: "late" }, evidence: null, measurements: [] } } });
  assert.equal(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json, before);
  assert.deepEqual(f.store.query("SELECT * FROM work_items WHERE id=?", ["work"])[0], work);
  assert.equal(JSON.parse(before as string).latestAttempt.id, current.attemptID);
  assert.equal(JSON.parse(before as string).outcome, null);
  assert.equal(f.store.query("SELECT * FROM action_reports WHERE action_id=? AND attempt_id=?", ["action", old.attemptID!]).length, 1);
});

test("T09 report that loses ownership at commit is retained without changing the replacement owner", t => {
  const f = fixture(); t.after(() => f.close());
  const old = f.claim("a", "first");
  f.service.dispatch({ grant: old, actionID: "action", attemptID: old.attemptID!, dispatchRequestID: "intent" });
  const originalCommit = f.store.commit.bind(f.store);
  let injected = false, replacementAttempt = "", replacementSnapshot: unknown, replacementWork: unknown;
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (input.kind === "action.report_received" && !injected) {
      injected = true;
      f.clock.advance(500);
      const replacement = f.claim("b", "replacement"); replacementAttempt = replacement.attemptID!;
      replacementSnapshot = f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json;
      replacementWork = f.store.query("SELECT * FROM work_items WHERE id=?", ["work"])[0];
    }
    return originalCommit(input);
  });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "late" }, evidence: null, measurements: [] } };
  assert.deepEqual(f.service.recordReport({ grant: old, actionID: "action", attemptID: old.attemptID!, phase: "execute", assignmentID: old.attemptID!, report }), { stored: true });
  assert(injected); assert(replacementAttempt);
  assert.equal(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json, replacementSnapshot);
  assert.deepEqual(f.store.query("SELECT * FROM work_items WHERE id=?", ["work"])[0], replacementWork);
  const current = JSON.parse(replacementSnapshot as string);
  assert.equal(current.latestAttempt.id, replacementAttempt); assert.equal(current.outcome, null);
  assert.equal(f.store.query("SELECT * FROM action_reports WHERE action_id=? AND attempt_id=?", ["action", old.attemptID!]).length, 1);
});

for (const when of ["before", "after"] as const) test(`T09 ${when} unknown report commit never falls back as a definite rejection`, t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "first");
  f.service.dispatch({ grant, actionID: "action", attemptID: grant.attemptID!, dispatchRequestID: "intent" });
  const originalCommit = f.store.commit.bind(f.store); let calls = 0, operationID = "";
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (input.kind !== "action.report_received") return originalCommit(input);
    calls++; operationID = input.operationID;
    if (when === "after") originalCommit(input);
    throw harnessError("INTERNAL_ERROR", "injected unknown report", { operationID }, "uncertain");
  });
  const report = { kind: "report" as const, value: { payload: { kind: "succeeded", value: "result" }, evidence: null, measurements: [] } };
  assert.throws(() => f.service.recordReport({ grant, actionID: "action", attemptID: grant.attemptID!, phase: "execute", assignmentID: grant.attemptID!, report }), error => (error as { info?: { disposition?: string } }).info?.disposition === "uncertain");
  assert.equal(calls, 1); assert(operationID);
  assert.equal(Boolean(f.store.getCommit(operationID)), when === "after");
  assert.equal(f.store.query("SELECT * FROM action_reports WHERE action_id=?", ["action"]).length, when === "after" ? 1 : 0);
});

test("T09 execute-intent unknown after commit replays the original identity without another dispatch", t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "first");
  const input = { grant, actionID: "action", attemptID: grant.attemptID!, dispatchRequestID: "intent" };
  const commit = f.store.commit.bind(f.store); let injected = false;
  t.mock.method(f.store, "commit", (batch: CommitBatch) => {
    if (batch.kind !== "action.execute_intent" || injected) return commit(batch);
    injected = true; commit(batch); throw harnessError("INTERNAL_ERROR", "lost intent response", { operationID: batch.operationID }, "uncertain");
  });
  assert.throws(() => f.service.dispatch(input), error => (error as { info?: { disposition?: string } }).info?.disposition === "uncertain");
  assert.deepEqual(f.service.dispatch(input), { executionCount: 1 });
  assert.throws(() => f.service.dispatch({ ...input, dispatchRequestID: "new-intent" }));
  assert.equal(f.store.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["attempt.execute_dispatched", "action"]).length, 1);
  const attempt = f.store.query("SELECT execute_dispatched,dispatch_request_id FROM action_attempt_state WHERE attempt_id=?", [grant.attemptID!])[0]!;
  assert.equal(attempt.execute_dispatched, 1); assert.equal(attempt.dispatch_request_id, "intent");
});

test("T09 checkpoint unknown is looked up by original identity and an old Attempt cannot overwrite it", t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "first");
  const input = { grant, actionID: "action", attemptID: grant.attemptID!, operationID: "save", expectedRevision: 0, value: { step: 1 } };
  const commit = f.store.commit.bind(f.store); let injected = false;
  t.mock.method(f.store, "commit", (batch: CommitBatch) => {
    if (batch.kind !== "action.checkpoint" || injected) return commit(batch);
    injected = true; commit(batch); throw harnessError("INTERNAL_ERROR", "lost checkpoint response", { operationID: batch.operationID }, "uncertain");
  });
  assert.throws(() => f.service.checkpoint(input), error => (error as { info?: { disposition?: string } }).info?.disposition === "uncertain");
  assert.deepEqual(f.service.readCheckpoint(input), { revision: 1, value: { step: 1 } });
  assert.deepEqual(f.service.checkpoint(input), { revision: 1, value: { step: 1 } });
  f.clock.advance(500);
  const replacement = f.claim("b", "replacement");
  assert.notEqual(replacement.attemptID, grant.attemptID);
  assert.throws(() => f.service.checkpoint({ ...input, operationID: "stale-save", expectedRevision: 1, value: { step: 2 } }));
  const row = f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!;
  assert.deepEqual(JSON.parse(row.snapshot_json as string).checkpoint, { revision: 1, value: { step: 1 } });
  assert.equal(f.store.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["checkpoint.committed", "action"]).length, 1);
});

test("T20 checkpoint replay retains the original receipt after lowering admission limits", t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "first");
  const input = { grant, actionID: "action", attemptID: grant.attemptID!, operationID: "same-save", expectedRevision: 0, value: "kept-value" };
  assert.deepEqual(f.service.checkpoint(input), { revision: 1, value: "kept-value" });
  const reduced = new ActionService(f.store, { clock: f.clock, maxValueBytes: 2, maxPayloadBytes: 1000000, maxResponseBytes: 1024, canDispatchRun: () => true });
  assert.deepEqual(reduced.checkpoint(input), { revision: 1, value: "kept-value" });
  assert.throws(() => reduced.checkpoint({ ...input, operationID: "different-save", expectedRevision: 1 }), error => (error as { info?: { code?: string } }).info?.code === "LIMIT_EXCEEDED");
  assert.equal(f.store.query("SELECT * FROM history WHERE type='checkpoint.committed' AND subject_id=?", ["action"]).length, 1);
});

test("P4 large checkpoint publishes one source atomically, resolves lost confirmation and keeps its original identity", async t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "large-save"), value = { text: "c".repeat(70000) };
  const input = { grant, actionID: "action", attemptID: grant.attemptID!, operationID: "large-operation", expectedRevision: 0, value };
  const commit = f.store.commit.bind(f.store), exec = DatabaseSync.prototype.exec; let injected = false, armed = false;
  t.mock.method(f.store, "commit", (batch: CommitBatch) => {
    const restore = setWholeJsonLimitForTest(65536);
    armed = batch.kind === "action.checkpoint" && !injected;
    try { return commit(batch); } finally { restore(); armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; exec.call(this, sql); throw new Error("lost checkpoint COMMIT acknowledgement"); }
    return exec.call(this, sql);
  });
  await assert.rejects(Promise.resolve(f.service.checkpoint(input)), (error: any) => error.info?.disposition === "uncertain");
  assert.equal(f.store.requiresRecovery, true); const pending = f.store.unresolvedCommit!;
  f.store.recoverAuthority(); assert.equal(f.store.matchesCommitEvidence(pending), true); f.store.finishRecovery();
  const expected = { revision: 1, value };
  assert.deepEqual(f.service.readCheckpoint(input), expected);
  assert.deepEqual(await f.service.checkpoint(input), expected);
  assert.throws(() => f.service.checkpoint({ ...input, value: { text: "different" } }), (error: any) => error.info?.code === "REQUEST_CONFLICT");
  const reduced = new ActionService(f.store, { clock: f.clock, maxValueBytes: 2, maxPayloadBytes: 1000000, canDispatchRun: () => true });
  assert.deepEqual(await reduced.checkpoint(input), expected);
  const row = f.store.query("SELECT * FROM actions WHERE id='action'")[0]!;
  assert.ok(Buffer.byteLength(row.snapshot_json as string) < 4096);
  assert.deepEqual((await readActionSnapshot(f.store, row)).checkpoint, expected);
  for (const receipt of f.store.query("SELECT request_json,data_json,result_json FROM history WHERE type IN ('action.checkpoint','checkpoint.committed')"))
    for (const name of ["request_json", "data_json", "result_json"]) assert.ok(Buffer.byteLength(receipt[name] as string) < 4096);
  const event = f.store.query("SELECT data_json FROM history WHERE type='checkpoint.committed'")[0]!;
  assert.deepEqual((await readCheckpointHistory(f.store, "action", event.data_json) as Record<string, Json>).checkpoint, expected);
  assert.equal(f.store.query("SELECT id FROM value_manifests WHERE id LIKE 'checkpoint:%'").length, 1);
  assert.equal(f.store.query("SELECT value_id FROM checkpoint_value_staging").length, 0);
  const encoded = JSON.parse(row.snapshot_json as string).checkpoint;
  assert.throws(() => readCheckpointValue(f.store, "foreign-action", encoded), /Checkpoint source evidence/);
  const reopened = new SQLiteStore(f.databasePath, { clock: f.clock });
  try {
    const service = new ActionService(reopened, { clock: f.clock, maxValueBytes: 2, maxPayloadBytes: 1000000, canDispatchRun: () => true });
    assert.deepEqual(service.readCheckpoint(input), expected);
    const current = reopened.query("SELECT * FROM actions WHERE id='action'")[0]!;
    assert.deepEqual((await readActionSnapshot(reopened, current)).checkpoint, expected);
  } finally { reopened.close(); }
});

test("P4 concurrent checkpoint deliveries keep one original save and retire the losing staging value", async t => {
  const f = fixture(); t.after(() => f.close()); const grant = f.claim("a", "concurrent-save");
  const input = { grant, actionID: "action", attemptID: grant.attemptID!, operationID: "concurrent-save", expectedRevision: 0, value: { text: "c".repeat(70000) } };
  const [first, second] = await Promise.all([f.service.checkpoint(input), f.service.checkpoint(input)]);
  assert.deepEqual(first, { revision: 1, value: input.value }); assert.deepEqual(second, first);
  await retireCheckpointValues(f.store);
  assert.equal(f.store.query("SELECT id FROM value_manifests WHERE id LIKE 'checkpoint:%'").length, 1);
  assert.equal(f.store.query("SELECT value_id FROM checkpoint_value_staging").length, 0);
  assert.equal(f.store.query("SELECT id FROM history WHERE type='checkpoint.committed'").length, 1);
});

for (const fault of ["cancel", "publish-failure"] as const) test(`P4 checkpoint ${fault} never acknowledges staging and safely retires unpublished values`, async t => {
  const f = fixture(); t.after(() => f.close()); const grant = f.claim("a", fault);
  const commit = f.store.commit.bind(f.store), exec = DatabaseSync.prototype.exec; let injected = false, armed = false;
  t.mock.method(f.store, "commit", (batch: CommitBatch) => {
    if (!injected && batch.kind === (fault === "cancel" ? "value.seal" : "action.checkpoint")) {
      if (fault === "publish-failure") { armed = true; try { return commit(batch); } finally { armed = false; } }
      injected = true;
      const row = f.store.query("SELECT snapshot_json FROM actions WHERE id='action'")[0]!, action = JSON.parse(row.snapshot_json as string);
      commit({ ...batch, operationID: "cancel-at-checkpoint-seal", kind: "test.cancel", subjectID: "action", request: null, writes: [write("UPDATE actions SET snapshot_json=? WHERE id=?", [{ json: { ...action, cancelRequested: true } }, "action"])], evidence: null, result: null });
    }
    return commit(batch);
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) { armed = false; injected = true; throw new Error("failed checkpoint COMMIT confirmation"); }
    return exec.call(this, sql);
  });
  const input = { grant, actionID: "action", attemptID: grant.attemptID!, operationID: fault, expectedRevision: 0, value: { text: "x".repeat(70000) } };
  await assert.rejects(Promise.resolve(f.service.checkpoint(input)), (error: any) => fault === "cancel" ? error.info?.code === "EXECUTION_FENCED" : error.info?.disposition === "uncertain");
  if (fault === "publish-failure") { f.store.recoverAuthority(); assert.equal(f.store.getCommit(f.store.unresolvedCommit!.operationID), null); f.store.finishRecovery(); }
  assert.equal(injected, true);
  assert.equal(f.service.readCheckpoint(input), null);
  assert.equal(f.store.query("SELECT id FROM history WHERE type='checkpoint.committed'").length, 0);
  assert.deepEqual(JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id='action'")[0]!.snapshot_json as string).checkpoint, { revision: 0, value: null });
  await retireCheckpointValues(f.store);
  assert.equal(f.store.query("SELECT id FROM value_manifests WHERE id LIKE 'checkpoint:%'").length, 0);
  assert.equal(f.store.query("SELECT value_id FROM checkpoint_value_staging").length, 0);
});

test("T20 checkpoint response check cannot bypass a concurrent Action revision", t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.claim("a", "first");
  const limited = new ActionService(f.store, { clock: f.clock, maxValueBytes: 100000, maxPayloadBytes: 1000000, maxResponseBytes: 10000, canDispatchRun: () => true });
  const commit = f.store.commit.bind(f.store); let raced = false;
  t.mock.method(f.store, "commit", (input: CommitBatch) => {
    if (input.kind === "action.checkpoint" && !raced) {
      raced = true;
      const row = f.store.query("SELECT snapshot_json FROM actions WHERE id='action'")[0]!;
      const old = JSON.parse(row.snapshot_json as string);
      const changed = { ...old, revision: old.revision + 1, blocked: { code: "RACE", message: "concurrent update", details: null } };
      commit(batch("checkpoint-race", [write("UPDATE actions SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [changed.revision, { json: changed }, "action", old.revision])]));
    }
    return commit(input);
  });
  assert.throws(() => limited.checkpoint({ grant, actionID: "action", attemptID: grant.attemptID!, operationID: "racing-save", expectedRevision: 0, value: "small" }),
    error => (error as { info?: { code?: string } }).info?.code === "REVISION_CONFLICT");
  assert(raced);
  const action = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id='action'")[0]!.snapshot_json as string);
  assert.deepEqual(action.checkpoint, { revision: 0, value: null }); assert.equal(action.blocked.code, "RACE");
  assert.equal(f.store.query("SELECT * FROM history WHERE type='checkpoint.committed' AND subject_id=?", ["action"]).length, 0);
});

for (const subject of ["run", "action"] as const) {
  test(`T09 ${subject} cancellation before dispatch fences execute intent and checkpoint`, t => {
    const f = fixture(); t.after(() => f.close());
    const grant = f.claim("a", "first");
    const table = subject === "run" ? "runs" : "actions", id = subject === "run" ? "run" : "action";
    const current = JSON.parse(f.store.query(`SELECT snapshot_json FROM ${table} WHERE id=?`, [id])[0]!.snapshot_json as string);
    f.store.commit(batch(`cancel-${subject}`, [write(`UPDATE ${table} SET snapshot_json=? WHERE id=?`, [{ json: { ...current, cancelRequested: true } }, id])]));
    assert.throws(() => f.service.dispatch({ grant, actionID: "action", attemptID: grant.attemptID!, dispatchRequestID: "blocked-intent" }));
    assert.throws(() => f.service.checkpoint({ grant, actionID: "action", attemptID: grant.attemptID!, operationID: "blocked-save", expectedRevision: 0, value: 1 }));
    const action = JSON.parse(f.store.query("SELECT snapshot_json FROM actions WHERE id=?", ["action"])[0]!.snapshot_json as string);
    assert.equal(action.executionCount, 0); assert.deepEqual(action.checkpoint, { revision: 0, value: null });
    assert.equal(f.store.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["attempt.execute_dispatched", "action"]).length, 0);
  });
}
