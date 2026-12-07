import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore, ValueStore, readActionControl, readFactOutcome, readProjectedJson, reportProjectionWrites, reportOperationID, reportValueOwner, readCommandRequest } from "../src/persistence/index.js";
import { canonicalJson } from "../src/contract/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";
import { migrate } from "../src/persistence/migrations.js";

test("T20 settlement projection migration preserves v30 inline history", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, 30);
    const original = JSON.stringify({ actionID: "old-action", outcome: { kind: "succeeded", value: "old-value" }, sourceObservationID: "old-observation", settledAt: 7 });
    db.prepare("INSERT INTO history(id,type,subject_id,at,request_json,data_json,result_json,request_hash) VALUES(?,?,?,?,?,?,?,?)")
      .run("old-settlement", "action.settled", "old-action", 7, "{}", original, "null", "");
    const before = db.prepare("SELECT checksum FROM schema_migrations WHERE version<=30 ORDER BY version").all();
    migrate(db);
    assert.deepEqual(db.prepare("SELECT checksum FROM schema_migrations WHERE version<=30 ORDER BY version").all(), before);
    const row = db.prepare("SELECT data_json,data_projection_id FROM history WHERE id='old-settlement'").get()!;
    assert.equal(row.data_json, original); assert.equal(row.data_projection_id, null);
  } finally { db.close(); }
});

test("T20 action outcome projection migration preserves v31 inline outcomes", () => {
  const db = new DatabaseSync(":memory:");
  try {
    migrate(db, 31);
    const outcome = JSON.stringify({ kind: "succeeded", value: { text: "original" } });
    db.prepare("INSERT INTO runs(id,principal_id,revision,epoch,frame_count,snapshot_json) VALUES(?,?,?,?,?,?)")
      .run("old-run", "principal", 0, 0, 0, "{}");
    db.prepare("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)")
      .run("old-action", "old-run", "key", 1, 0, "{}", outcome, JSON.stringify({ outcome: JSON.parse(outcome) }));
    const before = db.prepare("SELECT checksum FROM schema_migrations WHERE version<=31 ORDER BY version").all();
    migrate(db);
    assert.deepEqual(db.prepare("SELECT checksum FROM schema_migrations WHERE version<=31 ORDER BY version").all(), before);
    const row = db.prepare("SELECT outcome_json,outcome_projection_id,business_terminal FROM actions WHERE id='old-action'").get()!;
    assert.equal(row.outcome_json, outcome); assert.equal(row.outcome_projection_id, null); assert.equal(row.business_terminal, 1);
  } finally { db.close(); }
});

for (const scenario of ["known-limit", "ordinary-referenced", "ordinary-reference-resume-restart", "legacy-approved", "legacy-configuration", "legacy-referenced", "legacy-history-revoked", "legacy-validation-read-revoked", "legacy-validation-read-expired", "legacy-cancelled", "legacy-revoked-during-validation", "legacy-restart-during-validation", "legacy-reconcile-settled", "legacy-reconcile-retryable", "legacy-reconcile-unresolved"] as const) test(`T20 inflight report ${scenario}`, { timeout: 20000 }, async t => {
  const legacy = scenario !== "known-limit";
  const reconciliation = scenario.startsWith("legacy-reconcile-");
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-inflight-report-"));
  const databasePath = join(directory, "db.sqlite"), providerLog = join(directory, "provider.log");
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getHistory", "client.requestCancel");
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.resolveAction", "admin.recheckAction", "client.getAction"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: capacityRef.id }, { kind: "agent", id: agentRef.id }] } });
  const auth = new StaticAuthentication(credentials);
  let currentTime = Date.now();
  const nodeOptions = { clock: { now: () => currentTime }, sessionTTLms: 10000, assignmentTTLms: 5000, heartbeatMs: 200, pollMs: 5 };
  let service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 4096, maxValueBytes: 5000 }, node: nodeOptions });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let holdValidation = false, validationHeld = false, releaseValidation!: () => void;
  const validationBarrier = new Promise<void>(resolve => { releaseValidation = resolve; });
  let holdValueRead = false, valueReadHeld = false, releaseValueRead!: () => void, valueReadResponse: { ok: boolean; error?: { code?: string } } | undefined;
  const valueReadBarrier = new Promise<void>(resolve => { releaseValueRead = resolve; });
  let advanceHeld = false, releaseAdvance!: () => void;
  const advanceBarrier = new Promise<void>(resolve => { releaseAdvance = resolve; });
  let captured: { actionID: string; attemptID: string; body: string } | undefined;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction" && !captured && request.params.phase === (reconciliation ? "reconcile" : "execute")) {
      captured = { actionID: request.params.actionID, attemptID: request.params.attemptID, body: body.toString() };
      await barrier;
    }
    if (request.method === "report" && holdValidation) { validationHeld = true; await validationBarrier; }
    const heldRead = request.method === "readValidationValue" && holdValueRead && !valueReadHeld;
    if (heldRead) { valueReadHeld = true; await valueReadBarrier; }
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!,
      ...(typeof incoming.headers["harness-node-capability"] === "string" ? { "harness-node-capability": incoming.headers["harness-node-capability"] } : {}) }, body });
    const text = await response.text();
    if (heldRead) valueReadResponse = JSON.parse(text);
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-max-response-bytes")
      ? { "harness-max-response-bytes": response.headers.get("harness-max-response-bytes")! } : {}),
      ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) });
    outgoing.end(text);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { release(); releaseValidation(); releaseValueRead(); releaseAdvance(); await worker.close(); await client.close(); observer.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const executeReport = { payload: { kind: "succeeded" as const, value: "界".repeat(1200) }, evidence: { receipt: "provider-original" }, measurements: [{ name: "once", value: 1, unit: null }] };
  const reconcilePayload = scenario === "legacy-reconcile-retryable" ? { kind: "retryable" as const }
    : scenario === "legacy-reconcile-unresolved" ? { kind: "unresolved" as const, reason: { code: "UNKNOWN", message: "unknown", details: null } }
    : { kind: "settled" as const, result: executeReport.payload };
  const reconcileReport = { payload: reconcilePayload, evidence: executeReport.evidence, measurements: executeReport.measurements };
  const report = reconciliation ? reconcileReport : executeReport;
  const phase = reconciliation ? "reconcile" as const : "execute" as const;
  let executions = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executions++; appendFileSync(providerLog, `${context.actionID} ${context.attemptID}\n`, "utf8");
    if (reconciliation) throw new Error("provider effect completed but execute response was lost");
    return executeReport;
  }, async reconcile() { return reconcileReport; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.wake.kind !== "start") {
      if (scenario === "ordinary-reference-resume-restart") { advanceHeld = true; await advanceBarrier; }
      return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    }
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "inflight-lower-v", agent: agentRef, input: null, config: null });
  if (reconciliation) {
    const blocked = await eventually(() => { const item = observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0];
      const value = item && JSON.parse(item.snapshot_json as string); return value?.blocked ? value : false; }, "unknown execute effect blocked");
    const rechecker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
    try { await rechecker.admin.recheckAction({ requestKey: "legacy-recheck", actionID: blocked.id, expectedRevision: blocked.revision, reason: "query original provider effect" }); }
    finally { await rechecker.close(); }
  }
  await eventually(() => captured, "original report held before transmission to coordinator");
  assert(captured);
  assert(Buffer.byteLength(JSON.stringify(report)) < 5000);
  if (legacy) {
    // Reproduce the NULL column produced by upgrading a pre-v25 Attempt in this isolated test database.
    const fixture = new DatabaseSync(databasePath);
    try {
      fixture.exec("BEGIN IMMEDIATE; DROP TRIGGER action_attempt_report_value_limit_immutable");
      fixture.prepare("UPDATE action_attempt_state SET report_value_limit=NULL WHERE attempt_id=?").run(captured.attemptID);
      fixture.exec("CREATE TRIGGER action_attempt_report_value_limit_immutable BEFORE UPDATE OF report_value_limit ON action_attempt_state BEGIN SELECT RAISE(ABORT, 'immutable attempt report limit'); END; COMMIT");
    } finally { fixture.close(); }
  }
  await service.close();
  service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 4096, maxValueBytes: 128 }, node: nodeOptions });
  release();
  const row = await eventually(() => observer.query("SELECT id,attempt_id,report_json FROM action_reports WHERE action_id=? AND attempt_id=?", [captured!.actionID, captured!.attemptID])[0] ?? false, "late original report after restart");
  assert.equal(row.attempt_id, captured.attemptID);
  const providerRecord = readFileSync(providerLog, "utf8");
  assert.match(providerRecord, new RegExp(`^${captured.actionID} [^\\s]+\\n$`));
  if (!reconciliation) assert.equal(providerRecord, `${captured.actionID} ${captured.attemptID}\n`);
  t.diagnostic(JSON.stringify({ requestKey: "inflight-lower-v", runID: receipt.runID, actionID: captured.actionID, attemptID: captured.attemptID,
    reportBytes: Buffer.byteLength(JSON.stringify(report)), beforeV: 5000, afterV: 128, recordedKind: JSON.parse(row.report_json as string).kind,
    executions, provider: readFileSync(providerLog, "utf8").trim() }));
  assert.equal((JSON.parse(row.report_json as string) as { kind: string }).kind, "report");
  assert.deepEqual(JSON.parse(row.report_json as string), { kind: "report", value: report });
  assert.equal(executions, 1);
  if (["ordinary-referenced", "ordinary-reference-resume-restart", "legacy-referenced", "legacy-history-revoked", "legacy-validation-read-revoked", "legacy-validation-read-expired"].includes(scenario)) {
    // Upgrade fixture only: production reference intake remains disabled until
    // every existing reader has been converted. Publish the same immutable
    // source bytes and bind them to the original report receipt.
    const source = Buffer.from(canonicalJson({ kind: "report", value: report }));
    const attached = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    const value = { id: `test-value:${row.id}`, owner: reportValueOwner(attached.domainID, captured.actionID, captured.attemptID, phase), encoding: "utf8-v1",
      length: source.length, digest: createHash("sha256").update(source).digest("hex") };
    try {
      const values = new ValueStore(attached, source.length * 2); values.begin(value); values.append(value.id, value.owner, 0, source); await values.seal(value.id, value.owner);
      attached.commit({ operationID: `test:publish:${row.id}`, kind: "test.report_publication", subjectID: captured.actionID, request: {}, writes: [], valuePublications: [value], evidence: null, result: null });
    } finally { attached.close(); }
    const fixture = new DatabaseSync(databasePath);
    try {
      fixture.exec("BEGIN IMMEDIATE; DROP TRIGGER action_reports_immutable; DROP TRIGGER history_no_update");
      fixture.prepare("INSERT INTO value_references(value_id,operation_id) VALUES(?,?)").run(value.id, reportOperationID(captured.actionID, captured.attemptID, phase));
      fixture.prepare("UPDATE action_reports SET report_json='null',report_value_id=? WHERE id=?").run(value.id, row.id);
      const oldRequest = JSON.parse(fixture.prepare("SELECT request_json FROM history WHERE operation_id=?").get(reportOperationID(captured.actionID, captured.attemptID, phase))!.request_json as string);
      delete oldRequest.report;
      fixture.prepare("UPDATE history SET request_json=? WHERE operation_id=?").run(canonicalJson({ ...oldRequest, reportID: row.id, reportValue: value }), reportOperationID(captured.actionID, captured.attemptID, phase));
      fixture.exec("CREATE TRIGGER action_reports_immutable BEFORE UPDATE ON action_reports BEGIN SELECT RAISE(ABORT, 'immutable pending report'); END; CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END; COMMIT");
    } finally { fixture.close(); }
  }
  if (scenario === "legacy-referenced") {
    const projections = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    try {
      const projectionID = `test-observation:${row.id}`, reportID = row.id as string;
      const template = { attemptID: captured.attemptID, result: null, evidence: null, measurements: null, reported: null };
      const bindings = ["result", "evidence", "measurements", "report"].map((selector, index) => ({ reportID,
        path: [["result"], ["evidence"], ["measurements"], ["reported"]][index]!, selector: selector as "result" | "evidence" | "measurements" | "report" }));
      projections.commit({ operationID: `test:projection:${row.id}`, kind: "test.report_projection", subjectID: captured.actionID,
        request: { reportID }, writes: reportProjectionWrites(projectionID, captured.actionID, template, bindings), evidence: null, result: null });
      assert.deepEqual(await readProjectedJson(projections, "null", projectionID, captured.actionID),
        { attemptID: captured.attemptID, result: report.payload, evidence: report.evidence, measurements: report.measurements, reported: report });
      const persisted = projections.query("SELECT template_json FROM value_projections WHERE id=?", [projectionID])[0]!;
      assert((persisted.template_json as string).length < 200, "projection metadata must not embed the original report");
      await assert.rejects(readProjectedJson(projections, "null", projectionID, "other-action"));
      await assert.rejects(readProjectedJson(projections, "null", undefined, captured.actionID));
      const actionID = captured.actionID;
      assert.throws(() => reportProjectionWrites("duplicate", actionID, template, [bindings[0]!, bindings[0]!]));
      assert.throws(() => projections.commit({ operationID: "test:bad-projection", kind: "test.report_projection", subjectID: actionID,
        request: {}, writes: reportProjectionWrites("bad-projection", actionID, template, [{ ...bindings[0]!, reportID: "missing-report" }]), evidence: null, result: null }));
      assert.equal(projections.query("SELECT id FROM value_projections WHERE id='bad-projection'").length, 0);
    } finally { projections.close(); }
  }
  if (scenario === "ordinary-referenced" || scenario === "ordinary-reference-resume-restart") {
    // Model a normal known-limit reference receipt. This direct database setup
    // is not evidence that the production node upload path publishes refs.
    const fixture = new DatabaseSync(databasePath);
    try {
      fixture.exec("BEGIN IMMEDIATE; DROP TRIGGER action_attempt_report_value_limit_immutable");
      fixture.prepare("UPDATE action_attempt_state SET report_value_limit=5000 WHERE action_id=? AND attempt_id=?").run(captured.actionID, captured.attemptID);
      fixture.prepare("UPDATE report_processing SET state='new',revision=revision+1 WHERE report_id=? AND state='deferred'").run(row.id);
      fixture.exec("CREATE TRIGGER action_attempt_report_value_limit_immutable BEFORE UPDATE OF report_value_limit ON action_attempt_state BEGIN SELECT RAISE(ABORT, 'immutable attempt report limit'); END; COMMIT");
    } finally { fixture.close(); }
    const observed = await eventually(() => observer.query("SELECT snapshot_json,snapshot_projection_id FROM action_observations WHERE source_id=?", [row.id as string])[0] ?? false, "referenced original report observed");
    assert.equal(observed.snapshot_json, "null");
    assert.equal(observed.snapshot_projection_id, `observation:${row.id}`);
    const projectionReader = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    let observation: { reported: unknown; attemptID: string | null };
    try { observation = await readProjectedJson(projectionReader, observed.snapshot_json, observed.snapshot_projection_id, captured.actionID) as unknown as typeof observation; }
    finally { projectionReader.close(); }
    assert.deepEqual(observation.reported, report);
    assert.equal(observation.attemptID, captured.attemptID);
    const job = observer.query("SELECT j.payload_json FROM validation_jobs j JOIN prepare_rounds p ON p.id=j.round_id WHERE p.owner_kind='report' AND p.owner_id=? ORDER BY j.id LIMIT 1", [row.id as string])[0]!;
    const payload = JSON.parse(job.payload_json as string);
    assert.equal(payload.value, null); assert.equal(payload.context.reportEncoding, "report-ref-v1");
    assert.equal(payload.context.originalReportRef.id, `test-value:${row.id}`); assert.equal(Object.hasOwn(payload.context, "originalReport"), false);
    const fact = observer.query("SELECT action_id,outcome_json,outcome_projection_id FROM facts WHERE action_id=?", [captured.actionID])[0]!;
    assert.equal(fact.outcome_json, "null"); assert.equal(typeof fact.outcome_projection_id, "string");
    const factReader = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    try {
      assert.deepEqual(await readFactOutcome(factReader, fact), report.payload);
      const control = readActionControl(factReader, captured.actionID);
      assert.equal(control.encoding, "action-control-v1"); assert.equal(control.outcomeKind, "succeeded");
      assert.equal(control.latestAttempt?.id, captured.attemptID);
      assert.equal(Object.hasOwn(control, "outcome"), false); assert.equal(Object.hasOwn(control, "latestObservation"), false);
      assert.equal(factReader.query("SELECT id FROM history WHERE type='report.observed' AND json_extract(request_json,'$.actionControlDigest') IS NOT NULL AND subject_id=?", [captured.actionID]).length, 1);
    }
    finally { factReader.close(); }
    if (scenario === "ordinary-reference-resume-restart") {
      await eventually(() => advanceHeld, "resumed Driver holds the original referenced fact");
      const originalFrame = observer.query("SELECT id,number,input_json FROM frames WHERE run_id=? AND state='open'", [receipt.runID])[0]!;
      await service.close();
      await node.stop({ mode: "interrupt", timeoutMs: 0 });
      releaseAdvance(); currentTime += 5001;
      service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 4096, maxValueBytes: 128 }, node: nodeOptions });
      const recovering = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
      const inputs: unknown[] = [];
      try {
        const replacement = recovering.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
        replacement.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
          inputs.push(input); return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
        } });
        await replacement.start();
        await eventually(() => { const item = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
          return item && JSON.parse(item.snapshot_json as string).outcome?.kind === "succeeded"; }, "original resumed frame recovers and completes");
        assert.deepEqual(observer.query("SELECT id,number,input_json FROM frames WHERE id=?", [originalFrame.id as string])[0], originalFrame);
        assert.equal(inputs.length, 1);
        assert.deepEqual((inputs[0] as { wake: { facts: { outcome: unknown }[] } }).wake.facts[0]!.outcome, report.payload);
      } finally { await recovering.close(); }
    }
    await eventually(() => {
      const item = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
      return item && JSON.parse(item.snapshot_json as string).outcome?.kind === "succeeded";
    }, "Run receives referenced fact and completes");
    const eventRow = observer.query("SELECT data_json,data_projection_id FROM history WHERE subject_id=? AND type='action.observed' ORDER BY sequence DESC LIMIT 1", [captured.actionID])[0]!;
    assert.equal(eventRow.data_json, "null"); assert.equal(eventRow.data_projection_id, `history:observation:${row.id}`);
    const settledRow = observer.query("SELECT data_json,data_projection_id FROM history WHERE subject_id=? AND type='action.settled' ORDER BY sequence DESC LIMIT 1", [captured.actionID])[0]!;
    assert.equal(settledRow.data_json, "null"); assert.equal(settledRow.data_projection_id, `history:settlement:${row.id}`);
    const historyReader = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
    try {
      let cursor: string | undefined, settledCursor: string | undefined;
      for (;;) {
        const page = await historyReader.client.getHistory({ subject: { kind: "action", actionID: captured.actionID }, limit: 1, ...(cursor ? { cursor } : {}) });
        if (page.items[0]?.type === "action.settled") { settledCursor = cursor; break; }
        assert(page.nextCursor); cursor = page.nextCursor;
      }
      assert(settledCursor);
      let held = false, releaseRead!: () => void;
      const gate = new Promise<void>(resolve => { releaseRead = resolve; });
      const originalRead = ValueStore.prototype.read;
      const override = t.mock.method(ValueStore.prototype, "read", function (this: ValueStore, id: string, owner: string) {
        const source = originalRead.call(this, id, owner);
        return (async function* () { for await (const part of source) { held = true; await gate; yield part; } })();
      });
      try {
        const pending = historyReader.client.getHistory({ subject: { kind: "action", actionID: captured.actionID }, limit: 1, cursor: settledCursor });
        const denied = assert.rejects(pending, (error: unknown) => (error as { info?: { code?: string } }).info?.code === "FORBIDDEN");
        await eventually(() => held, "projected history read is paused");
        auth.replace(credentials.map(entry => entry.token === "alice-token" ? { ...entry, grant: { ...entry.grant,
          definitions: entry.grant.definitions.filter(definition => definition.kind !== "capacity") } } : entry));
        releaseRead(); await denied;
      } finally { releaseRead(); override.mock.restore(); auth.replace(credentials); }
      const history = await historyReader.client.getHistory({ subject: { kind: "action", actionID: captured.actionID } });
      const item = history.items.find(entry => entry.type === "action.observed"); assert(item);
      assert.deepEqual((item.data as { observation: { reported: unknown } }).observation.reported, report);
      const settled = history.items.find(entry => entry.type === "action.settled"); assert(settled);
      assert.deepEqual(settled.data, { actionID: captured.actionID, outcome: report.payload, sourceObservationID: row.id, settledAt: (settled.data as { settledAt: number }).settledAt });
    } finally { await historyReader.close(); }
    const receiptStore = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    try {
      const batch = { operationID: "test:projection-replay", kind: "test.projection_replay", subjectID: captured.actionID, request: { reportID: row.id as string },
        writes: [], events: [{ type: "action.observed", subjectID: captured.actionID, data: null, dataProjectionID: `history:observation:${row.id}` }], evidence: null, result: null };
      assert.deepEqual(receiptStore.commit(batch), receiptStore.commit(batch));
      assert.throws(() => receiptStore.commit({ ...batch, events: [{ ...batch.events[0]!, dataProjectionID: "different-projection" }] }),
        (error: unknown) => (error as { info?: { code?: string } }).info?.code === "REQUEST_CONFLICT");
      assert.equal(receiptStore.query("SELECT count(*) n FROM history WHERE type='action.observed' AND data_projection_id=?", [`history:observation:${row.id}`])[0]!.n, 2);
      const settledBatch = { ...batch, operationID: "test:settlement-replay", events: [{ type: "action.settled", subjectID: captured.actionID, data: null, dataProjectionID: `history:settlement:${row.id}` }] };
      assert.deepEqual(receiptStore.commit(settledBatch), receiptStore.commit(settledBatch));
      assert.throws(() => receiptStore.commit({ ...settledBatch, events: [{ ...settledBatch.events[0]!, dataProjectionID: "different-projection" }] }),
        (error: unknown) => (error as { info?: { code?: string } }).info?.code === "REQUEST_CONFLICT");
      const badProjection = `bad:settlement:${row.id}`, failedOperation = "test:bad-settlement-atomic", actionID = captured.actionID;
      assert.throws(() => receiptStore.commit({ operationID: failedOperation, kind: "test.bad_settlement", subjectID: actionID,
        request: {}, writes: reportProjectionWrites(badProjection, actionID, { actionID, outcome: null, sourceObservationID: "different-report", settledAt: 1 },
          [{ reportID: row.id as string, path: ["outcome"], selector: "result" }]),
        events: [{ type: "action.settled", subjectID: actionID, data: null, dataProjectionID: badProjection }], evidence: null, result: null }));
      assert.equal(receiptStore.query("SELECT id FROM value_projections WHERE id=?", [badProjection]).length, 0);
      assert.equal(receiptStore.query("SELECT id FROM history WHERE operation_id=?", [failedOperation]).length, 0);
    } finally { receiptStore.close(); }
    assert.equal(executions, 1);
    await service.close();
    service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 4096, maxValueBytes: 128 }, node: nodeOptions });
    const afterRestart = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
    try {
      const history = await afterRestart.client.getHistory({ subject: { kind: "action", actionID: captured.actionID } });
      const item = history.items.find(entry => entry.type === "action.observed"); assert(item);
      assert.deepEqual((item.data as { observation: { reported: unknown } }).observation.reported, report);
      const settled = history.items.find(entry => entry.type === "action.settled"); assert(settled);
      assert.deepEqual((settled.data as { outcome: unknown }).outcome, report.payload);
    } finally { await afterRestart.close(); }
    assert.equal(executions, 1);
    const corrupt = new DatabaseSync(databasePath);
    try {
      corrupt.exec("BEGIN IMMEDIATE; DROP TRIGGER history_no_update");
      corrupt.prepare("UPDATE history SET request_json=json_set(request_json,'$.actionControlDigest',?) WHERE operation_id=?").run("0".repeat(64), `report.observe:${row.id}`);
      corrupt.exec("CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END; COMMIT");
    } finally { corrupt.close(); }
    const checkControl = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    const checkedActionID = captured.actionID;
    try { assert.throws(() => readActionControl(checkControl, checkedActionID)); }
    finally { checkControl.close(); }
    // A control row without its receipt evidence must fail closed too; it
    // must not fall back to the old inline snapshot merely because the
    // evidence field is absent.
    const missingEvidence = new DatabaseSync(databasePath);
    try {
      missingEvidence.exec("BEGIN IMMEDIATE; DROP TRIGGER history_no_update");
      missingEvidence.prepare("UPDATE history SET request_json=json_remove(request_json,'$.actionControlDigest') WHERE operation_id=?").run(`report.observe:${row.id}`);
      missingEvidence.exec("CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END; COMMIT");
    } finally { missingEvidence.close(); }
    const missingControl = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    try { assert.throws(() => readActionControl(missingControl, checkedActionID)); }
    finally { missingControl.close(); }
    return;
  }
  if (legacy) {
    assert.equal(observer.query("SELECT state FROM report_processing WHERE report_id=?", [row.id as string])[0]!.state, "deferred");
    assert.equal(observer.query("SELECT id FROM action_observations WHERE source_id=?", [row.id as string]).length, 0);
    const persistedEvent = observer.query("SELECT data_json FROM history WHERE subject_id=? AND type='action.report_limit_unknown'", [captured.actionID])[0]!;
    assert.deepEqual(JSON.parse(persistedEvent.data_json as string).reported, report);
    // Simulate an event written by the earlier v25 implementation: its
    // immutable associated report exists but the event contains only its ID.
    {
      const fixture = new DatabaseSync(databasePath);
      try {
        fixture.exec("BEGIN IMMEDIATE; DROP TRIGGER history_no_update");
        fixture.prepare("UPDATE history SET data_json=? WHERE subject_id=? AND type='action.report_limit_unknown'").run(JSON.stringify({ actionID: captured.actionID, attemptID: captured.attemptID,
          reportID: row.id, reason: "legacy_attempt_limit_unavailable" }), captured.actionID);
        fixture.exec("CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END; COMMIT");
      } finally { fixture.close(); }
    }
    const reader = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
    try {
      if (scenario === "legacy-history-revoked") {
        let held = false, releaseRead!: () => void;
        const gate = new Promise<void>(resolve => { releaseRead = resolve; });
        const originalRead = ValueStore.prototype.read;
        const override = t.mock.method(ValueStore.prototype, "read", function (this: ValueStore, id: string, owner: string) {
          const source = originalRead.call(this, id, owner);
          return (async function* () { for await (const part of source) { held = true; await gate; yield part; } })();
        });
        try {
          const pending = reader.client.getHistory({ subject: { kind: "action", actionID: captured.actionID } });
          const rejected = assert.rejects(pending, (error: unknown) => (error as { info?: { code?: string } }).info?.code === "FORBIDDEN");
          await eventually(() => held, "history reference read is paused");
          auth.replace(credentials.map(entry => entry.token === "alice-token" ? { ...entry, grant: { ...entry.grant,
            definitions: entry.grant.definitions.filter(definition => definition.kind !== "capacity") } } : entry));
          releaseRead(); await rejected;
        } finally { releaseRead(); override.mock.restore(); auth.replace(credentials); }
      }
      const history = await reader.client.getHistory({ subject: { kind: "action", actionID: captured.actionID } });
      const event = history.items.find(item => item.type === "action.report_limit_unknown");
      assert(event);
      assert.deepEqual(event.data, { actionID: captured.actionID, attemptID: captured.attemptID, reportID: row.id,
        reason: "legacy_attempt_limit_unavailable", phase, reported: report });
    } finally { await reader.close(); }
    const activeAdmin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
    try {
      const activeAction = await activeAdmin.client.getAction({ actionID: captured.actionID });
      const activeRequest = { requestKey: "active-legacy", actionID: captured.actionID, expectedRevision: activeAction.revision, evidence: { approval: "admin-reviewed" },
        resolution: { kind: "legacy_report" as const, reportID: row.id as string, attemptID: captured.attemptID, phase,
          reportDigest: createHash("sha256").update(canonicalJson({ kind: "report", value: report })).digest("hex"), maxValueBytes: 5000,
          basis: "administrator_approval" as const, source: "reviewed retained report", scope: "this original report" } };
      await assert.rejects(activeAdmin.admin.resolveAction(activeRequest), (error: unknown) => ["STATE_CONFLICT", "RECONCILIATION_REQUIRED"].includes((error as { info?: { code?: string } }).info?.code ?? ""));
    } finally { await activeAdmin.close(); }
    await node.stop({ mode: "interrupt", timeoutMs: 1000 });
    currentTime += 5001;
    if (scenario === "legacy-cancelled") {
      const cancelling = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
      try { await cancelling.client.requestCancel({ requestKey: "cancel-legacy", runID: receipt.runID, reason: "cancel while report is deferred" }); }
      finally { await cancelling.close(); }
      await eventually(() => {
        const item = observer.query("SELECT snapshot_json FROM actions WHERE id=?", [captured!.actionID])[0];
        return item && JSON.parse(item.snapshot_json as string).outcome?.kind === "cancelled";
      }, "cancelled Action before legacy processing");
    }
    const validator = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    validator.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { throw new Error("legacy handling must not execute"); }, async reconcile() { throw new Error("legacy handling must not reconcile"); } }, { create() { return {}; } });
    await validator.start();
    const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
    try {
      const action = await admin.client.getAction({ actionID: captured.actionID });
      const digest = createHash("sha256").update(canonicalJson({ kind: "report", value: report })).digest("hex");
      const request = { requestKey: "legacy-resolution", actionID: captured.actionID, expectedRevision: action.revision,
        resolution: { kind: "legacy_report" as const, reportID: row.id as string, attemptID: captured.attemptID, phase,
          reportDigest: digest, maxValueBytes: 5000, basis: scenario === "legacy-configuration" ? "recorded_configuration" as const : "administrator_approval" as const,
          source: scenario === "legacy-configuration" ? "deployment record: old cluster" : "reviewed retained report", scope: "this original report" }, evidence: { approval: "admin-reviewed" } };
      const rejected = (code: string) => (error: unknown) => (error as { info?: { code?: string } }).info?.code === code;
      if (scenario === "legacy-reconcile-retryable" || scenario === "legacy-reconcile-unresolved") {
        await assert.rejects(admin.admin.resolveAction(request), rejected("RECONCILIATION_REQUIRED"));
        assert.equal(observer.query("SELECT state FROM report_processing WHERE report_id=?", [row.id as string])[0]!.state, "deferred");
        assert.equal(observer.query("SELECT id FROM action_observations WHERE source_id=?", [row.id as string]).length, 0);
        assert.equal(observer.query("SELECT action_id FROM action_retry_authorizations WHERE action_id=?", [captured.actionID]).length, 0);
        assert.equal(executions, 1);
        return;
      }
      await assert.rejects(admin.admin.resolveAction({ ...request, requestKey: "bad-digest", resolution: { ...request.resolution, reportDigest: "0".repeat(64) } }), rejected("INVALID_ARGUMENT"));
      await assert.rejects(admin.admin.resolveAction({ ...request, requestKey: "bad-attempt", resolution: { ...request.resolution, attemptID: "another-attempt" } }), rejected("STATE_CONFLICT"));
      await assert.rejects(admin.admin.resolveAction({ ...request, requestKey: "bad-revision", expectedRevision: action.revision + 1 }), rejected("REVISION_CONFLICT"));
      await assert.rejects(admin.admin.resolveAction({ ...request, requestKey: "bad-budget", resolution: { ...request.resolution, maxValueBytes: 128 } }), rejected("LIMIT_EXCEEDED"));
      auth.replace(credentials.filter(value => value.token !== "admin-token"));
      await assert.rejects(admin.admin.resolveAction({ ...request, requestKey: "revoked" }));
      auth.replace(credentials);
      assert.equal(observer.query("SELECT state FROM report_processing WHERE report_id=?", [row.id as string])[0]!.state, "deferred");
      if (scenario === "legacy-revoked-during-validation") {
        holdValidation = true;
        const pending = admin.admin.resolveAction(request);
        await eventually(() => validationHeld, "legacy output validation held before report");
        auth.replace(credentials.map(entry => entry.token === "admin-token" ? { ...entry, grant: { ...entry.grant, managedPrincipalIDs: [] } } : entry));
        await assert.rejects(pending, (error: unknown) => (error as { info?: { disposition?: string } }).info?.disposition === "uncertain");
        releaseValidation();
        holdValidation = false;
        assert.equal(observer.query("SELECT state FROM report_processing WHERE report_id=?", [row.id as string])[0]!.state, "deferred");
        assert.equal(observer.query("SELECT id FROM action_observations WHERE source_id=?", [row.id as string]).length, 0);
        currentTime += 30001;
        auth.replace(credentials);
        await assert.rejects(admin.admin.resolveAction(request), rejected("VERSION_UNAVAILABLE"));
        assert.equal(executions, 1);
        return;
      }
      if (scenario === "legacy-validation-read-revoked" || scenario === "legacy-validation-read-expired") {
        holdValueRead = true;
        const pending = admin.admin.resolveAction(request);
        const result = pending.then(value => ({ value }), error => ({ error }));
        await eventually(() => valueReadHeld, "original report value read is held");
        if (scenario === "legacy-validation-read-revoked") {
          auth.replace(credentials.map(entry => entry.token === "admin-token" ? { ...entry, grant: { ...entry.grant, managedPrincipalIDs: [] } } : entry));
        } else currentTime += 5001;
        releaseValueRead();
        const rejectedRead = await eventually(() => valueReadResponse, "old report value read was denied");
        assert.equal(rejectedRead.ok, false);
        assert.equal(rejectedRead.error?.code, scenario === "legacy-validation-read-revoked" ? "FORBIDDEN" : "EXECUTION_FENCED");
        if (scenario === "legacy-validation-read-revoked") {
          const settled = await result;
          assert("error" in settled);
          assert.equal(observer.query("SELECT state FROM report_processing WHERE report_id=?", [row.id as string])[0]!.state, "deferred");
          assert.equal(observer.query("SELECT id FROM action_observations WHERE source_id=?", [row.id as string]).length, 0);
          currentTime += 30001; auth.replace(credentials);
          await assert.rejects(admin.admin.resolveAction(request), rejected("VERSION_UNAVAILABLE"));
        } else {
          const settled = await result;
          assert("value" in settled);
          assert.deepEqual(settled.value.latestObservation?.reported, report);
        }
        assert.equal(executions, 1);
        return;
      }
      if (scenario === "legacy-restart-during-validation") {
        holdValidation = true;
        const pending = admin.admin.resolveAction(request);
        const pendingFailure = assert.rejects(pending, (error: unknown) => (error as { info?: { disposition?: string } }).info?.disposition === "uncertain");
        await eventually(() => validationHeld, "legacy validation report held before coordinator restart");
        await service.close();
        await pendingFailure;
        releaseValidation(); holdValidation = false;
        currentTime += 5001;
        service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 4096, maxValueBytes: 128 }, node: nodeOptions });
        const recoveryWorker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
        const recoveryAdmin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
        try {
          const recoveryNode = recoveryWorker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
          recoveryNode.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { throw new Error("recovery must not execute"); }, async reconcile() { throw new Error("recovery must not reconcile"); } }, { create() { return {}; } });
          await recoveryNode.start();
          const recovered = await recoveryAdmin.admin.resolveAction(request);
          assert.equal(recovered.latestObservation?.attemptID, captured.attemptID);
          assert.deepEqual(recovered.latestObservation?.reported, report);
          assert.equal(observer.query("SELECT state FROM report_processing WHERE report_id=?", [row.id as string])[0]!.state, "done");
          assert.equal(executions, 1);
        } finally { await recoveryAdmin.close(); await recoveryWorker.close(); }
        return;
      }
      const resolved = await admin.admin.resolveAction(request);
      assert.equal(resolved.latestObservation?.attemptID, captured.attemptID);
      assert.deepEqual(resolved.latestObservation?.reported, report);
      if (scenario === "legacy-cancelled") {
        assert.equal(resolved.outcome?.kind, "cancelled");
        assert.equal(resolved.latestObservation?.acceptedAsOutcome, false);
      } else assert.equal(resolved.outcome?.kind, "succeeded");
      assert.equal((await admin.admin.resolveAction(request)).revision, resolved.revision);
      assert.equal(observer.query("SELECT state FROM report_processing WHERE report_id=?", [row.id as string])[0]!.state, "done");
      assert.equal(observer.query("SELECT report_value_limit FROM action_attempt_state WHERE attempt_id=?", [captured.attemptID])[0]!.report_value_limit, null);
      const audit = observer.query("SELECT request_json,status FROM commands WHERE principal_id='admin' AND request_key=?", [request.requestKey])[0]!;
      assert.equal(audit.status, "applied");
      assert.deepEqual(readCommandRequest(observer, audit.request_json), request);
      if (scenario === "legacy-approved") {
        const persisted = observer.query("SELECT data_json,data_projection_id FROM history WHERE subject_id=? AND type='action.settled' ORDER BY sequence DESC LIMIT 1", [captured.actionID])[0]!;
        assert.equal(persisted.data_projection_id, null);
        const oldEvent = JSON.parse(persisted.data_json as string);
        assert.deepEqual(oldEvent.outcome, report.payload);
        const oldReader = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
        try {
          const page = await oldReader.client.getHistory({ subject: { kind: "action", actionID: captured.actionID } });
          const settled = page.items.find(item => item.type === "action.settled"); assert(settled);
          assert.deepEqual(settled.data, oldEvent);
        } finally { await oldReader.close(); }
      }
      if (scenario === "legacy-referenced" || scenario === "legacy-history-revoked") {
        const job = observer.query("SELECT j.payload_json FROM validation_jobs j JOIN prepare_rounds p ON p.id=j.round_id WHERE p.owner_kind='command' AND p.owner_id=? ORDER BY j.id LIMIT 1", [`resolve:${canonicalJson(["admin", request.requestKey])}`])[0]!;
        const payload = JSON.parse(job.payload_json as string);
        assert.equal(payload.value, null);
        assert.equal(payload.context.reportEncoding, "report-ref-v1");
        assert.equal(payload.context.originalReportRef.id, `test-value:${row.id}`);
        assert.equal(Object.hasOwn(payload.context, "originalReport"), false);
      }
      assert.equal(executions, 1);
      await service.close();
      service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 4096, maxValueBytes: 128 }, node: nodeOptions });
      const restartedAdmin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
      try { assert.deepEqual(await restartedAdmin.admin.resolveAction(request), resolved); }
      finally { await restartedAdmin.close(); }
      assert.equal(executions, 1);
    } finally { await admin.close(); }
    return;
  }
  const observation = await eventually(() => observer.query("SELECT id,attempt_id,snapshot_json FROM action_observations WHERE source_id=?", [row.id as string])[0] ?? false,
    "late report observation retained");
  assert.equal(observation.attempt_id, captured.attemptID);
  assert.deepEqual(JSON.parse(observation.snapshot_json as string).reported, report);
  const metrics = observer.query("SELECT sample_json FROM action_measurements WHERE observation_id=? ORDER BY ordinal", [observation.id as string]);
  assert.deepEqual(metrics.map(item => JSON.parse(item.sample_json as string)), report.measurements);
});
