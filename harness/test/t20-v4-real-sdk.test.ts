import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { AsyncReportSpool } from "../../dist/harness/src/capacity/report-spool-async.js";
import { startCoordinator } from "../src/bootstrap.js";
import { ActionService } from "../src/execution/action.js";
import { StaticAuthentication } from "../src/message/index.js";
import { readActionReuseIdentity, readActionSnapshot, readInlineActionSnapshot, SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }
test("T20 test-only v4 real SDK streams and publishes the original report while another action renews", { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-large-report-renewal-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory", "client.getAction", "client.listActions", "client.requestCancel");
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.recheckAction", "admin.resolveAction"], managedPrincipalIDs: ["alice"],
    definitions: [{ kind: "agent", id: agentRef.id }, { kind: "capacity", id: capacityRef.id }] } });
  const auth = new StaticAuthentication(credentials); let service = await startCoordinator({ databasePath, authentication: auth,
    limits: { maxPayloadBytes: 10000, maxValueBytes: 512 * 1024, maxFrameBytes: 1_000_000, maxResponseBytes: 10000 },
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } }, { enableBoundReportTransfer: true });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let reportFrames = 0, validationReads = 0, outputValidations = 0, droppedAck = false;
  const traffic: Record<string, number> = {};
  const nodeErrors: unknown[] = [];
  const claimRequests = new Map<string, string>(), changedClaims: unknown[] = [];
  const finalFrames: Array<{ transferID: string; offset: string; total: string; digest: string; body: Buffer; acknowledgement: unknown; dropped: boolean }> = [];
  const removedSpoolKeys: string[] = [];
  const reportHold = deferred<void>(), validationHold = deferred<void>(); let reportHeldAt = 0, validationHeld = false;
  const renewals: Array<{ actionID: string; attemptID: string; epoch: number; at: number }> = [], dispatches: any[] = [], saves: Array<{ key: string; actionID: string; ms: number; end: number }> = [];
  const originalSave = AsyncReportSpool.prototype.save;
  t.mock.method(AsyncReportSpool.prototype, "save", async function(this: AsyncReportSpool, ...args: Parameters<AsyncReportSpool["save"]>) {
    const begin = performance.now(); try { return await originalSave.apply(this, args); } finally { saves.push({ key: args[0], actionID: args[1].actionID, ms: performance.now() - begin, end: performance.now() }); }
  });
  const originalRemove = AsyncReportSpool.prototype.remove;
  t.mock.method(AsyncReportSpool.prototype, "remove", async function(this: AsyncReportSpool, key: string) {
    await originalRemove.call(this, key); removedSpoolKeys.push(key);
  });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
    const request = incoming.url === "/v1/node" ? JSON.parse(body.toString()) : null;
    if (request?.method === "claim") {
      const key = request.params.claimRequestID, encoded = JSON.stringify(request.params), prior = claimRequests.get(key);
      if (prior && prior !== encoded) changedClaims.push({ previous: JSON.parse(prior), replay: request.params });
      claimRequests.set(key, encoded);
    }
    const route = request?.method ?? incoming.url!; traffic[`start:${route}`] = (traffic[`start:${route}`] ?? 0) + 1;
    if (request?.method === "dispatchAction") dispatches.push(request.params);
    if (request?.method === "readValidationValue") { validationReads++; if (!validationHeld) { validationHeld = true; await validationHold.promise; } }
    if (incoming.url === "/v4/bound-report-fragment") { reportFrames++; if (reportFrames === 2) { reportHeldAt = performance.now(); await reportHold.promise; } }
    const headers: Record<string, string> = {}; for (const [name, value] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof value === "string") headers[name] = value;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body }); const bytes = Buffer.from(await response.arrayBuffer());
    traffic[`end:${route}:${response.status}`] = (traffic[`end:${route}:${response.status}`] ?? 0) + 1;
    if (incoming.url === "/v4/bound-report-fragment" && incoming.headers["harness-node-report-expires-at"]) {
      const drop = response.status === 200 && !droppedAck;
      finalFrames.push({ transferID: String(incoming.headers["harness-transfer-id"]), offset: String(incoming.headers["harness-fragment-offset"]),
        total: String(incoming.headers["harness-fragment-total"]), digest: String(incoming.headers["harness-fragment-sha256"]), body: Buffer.from(body),
        acknowledgement: JSON.parse(bytes.toString()), dropped: drop });
      if (drop) { droppedAck = true; outgoing.destroy(); return; }
    }
    if (request?.method === "renewLease") { const envelope = JSON.parse(bytes.toString()); if (envelope.ok && request.params.grant.kind === "action") renewals.push({ actionID: request.params.grant.subjectID, attemptID: request.params.grant.attemptID, epoch: request.params.grant.epoch, at: performance.now() }); }
    const returned: Record<string, string> = {}; for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) returned[name] = value;
    outgoing.writeHead(response.status, returned); outgoing.end(bytes);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const releaseLarge = deferred<void>(), releaseSmall = deferred<void>(); const lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable();
  t.after(async () => { releaseLarge.resolve(); releaseSmall.resolve(); reportHold.resolve(); validationHold.resolve(); lag.disable(); await worker.close({ timeoutMs: 1000 }); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  let calls = 0; const tasks = new Map<string, { actionID: string; attemptID: string; signal: AbortSignal }>();
  const large = "x".repeat(90_000), node = worker.createNode({ nodeID: "node-a", onError: error => nodeErrors.push(error), concurrency: { runs: 1, actions: 2 }, reportSpool: { directory: join(directory, "node"), maxBytes: 40 * 1024 * 1024 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput(value) { if (value === large) outputValidations++; }, async execute(input, context) {
    calls++; const which = input as string; tasks.set(which, { actionID: context.actionID, attemptID: context.attemptID, signal: context.signal }); provider.apply(context.actionID, which);
    if (which === "large") { await releaseLarge.promise; return { payload: { kind: "succeeded", value: large }, evidence: null, measurements: [] }; }
    await releaseSmall.promise; return { payload: { kind: "succeeded", value: "small" }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start" || input.continuation.entry === "next"
    ? { kind: "dispatch", continuation: { entry: input.wake.kind === "start" ? "next" : "done", state: null }, actions: ["large", "small"].map(key => ({ key, kind: "capacity" as const, target: capacityRef, input: key, config: null })), wait: { all: ["large", "small"] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "large-report-renewal", agent: agentRef, input: null, config: null });
  await eventually(() => tasks.size === 2, "both original Action executions", 10000);
  const a = tasks.get("large")!, b = tasks.get("small")!;
  const before = await eventually(() => renewals.find(item => item.actionID === b.actionID && item.attemptID === b.attemptID) ?? false, "second Action renewed before report", 10000);
  const dispatchA = dispatches.find(item => item.actionID === a.actionID), dispatchB = dispatches.find(item => item.actionID === b.actionID); assert(dispatchA && dispatchB);
  assert.equal(before.epoch, dispatchB.grant.epoch); releaseLarge.resolve();
  await eventually(() => reportHeldAt > 0, "report transfer is paused", 10000);
  await eventually(() => renewals.some(item => item.actionID === b.actionID && item.attemptID === b.attemptID && item.at > reportHeldAt) || false,
    "second original Action renews while report upload is paused", 5000);
  assert.equal(observer.query("SELECT count(*) n FROM report_transfer_bindings WHERE state='active'")[0]!.n, 1);
  reportHold.resolve();
  const report = await eventually(() => observer.query("SELECT id,attempt_id,authority_json FROM action_reports WHERE action_id=?", [a.actionID])[0] ?? false, "large report admitted", 15000);
  assert.equal(report.attempt_id, a.attemptID); assert.notEqual(report.authority_json, null, "large Report must retain valid authority");
  await eventually(() => validationHeld, "referenced output validation is paused before settlement", 10000);
  assert.equal(observer.query("SELECT count(*) n FROM facts WHERE action_id=?", [a.actionID])[0]!.n, 0);
  const saved = saves.find(item => item.actionID === a.actionID); assert(saved);
  await eventually(() => removedSpoolKeys.includes(saved.key), "original durable report is removed after replay acknowledgement", 10000);
  assert.ok(finalFrames.length >= 2);
  const dropped = finalFrames[0]!, replayed = finalFrames.find(item => !item.dropped && item.transferID === dropped.transferID);
  assert.equal(dropped.dropped, true); assert(replayed);
  assert.equal(replayed.offset, dropped.offset); assert.equal(replayed.total, dropped.total);
  assert.equal(replayed.digest, dropped.digest); assert.deepEqual(replayed.body, dropped.body);
  assert.deepEqual(dropped.acknowledgement, { version: 4, transferID: dropped.transferID, nextOffset: Number(dropped.total), stored: true });
  assert.deepEqual(replayed.acknowledgement, dropped.acknowledgement);
  await service.close();
  service = await startCoordinator({ databasePath, authentication: auth,
    limits: { maxPayloadBytes: 10000, maxValueBytes: 512 * 1024, maxFrameBytes: 1_000_000, maxResponseBytes: 10000 },
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } }, { enableBoundReportTransfer: true });
  validationHold.resolve();
  const save = saves.find(item => item.actionID === a.actionID); assert(save);
  await eventually(() => renewals.some(item => item.actionID === b.actionID && item.at > save.end) || false, "second Action renewed after spool save", 5000)
    .catch(error => { t.diagnostic(JSON.stringify({ runID: run.runID, largeActionID: a.actionID, largeAttemptID: a.attemptID, smallActionID: b.actionID,
      smallAttemptID: b.attemptID, originalLargeEpoch: dispatchA.grant.epoch, originalSmallEpoch: dispatchB.grant.epoch, spoolSaveMs: save.ms,
      eventLoopMaxMs: lag.max / 1e6, eventLoopP99Ms: lag.percentile(99) / 1e6, smallAborted: b.signal.aborted,
      smallRenewals: renewals.filter(item => item.actionID === b.actionID), smallLease: observer.query("SELECT epoch,released,attempt_id,expires_at FROM business_leases WHERE kind='action' AND subject_id=?", [b.actionID])[0],
      now: Date.now(), providerEffects: provider.records().effects.length, providerRequests: provider.records().requests.length })); throw error; });
  assert.equal(b.signal.aborted, false, "spool save must not expire the other Action context");
  const lease = observer.query("SELECT epoch,released,attempt_id,expires_at FROM business_leases WHERE kind='action' AND subject_id=?", [b.actionID])[0]!;
  assert.equal(lease.epoch, dispatchB.grant.epoch); assert.equal(lease.attempt_id, b.attemptID); assert.equal(lease.released, 0);
  assert.deepEqual(changedClaims, [], "same claim identity must retain its initial availability");
  assert.equal(calls, 2); assert.equal(provider.records().effects.length, 2); assert.equal(provider.records().requests.length, 2);
  assert.deepEqual(provider.records().effects.map(({ key, value }) => ({ key, value })).sort((x, y) => x.key.localeCompare(y.key)),
    [{ key: a.actionID, value: "large" }, { key: b.actionID, value: "small" }].sort((x, y) => x.key.localeCompare(y.key)));
  assert.deepEqual(provider.records().requests.map(({ key, value }) => ({ key, value })).sort((x, y) => x.key.localeCompare(y.key)),
    [{ key: a.actionID, value: "large" }, { key: b.actionID, value: "small" }].sort((x, y) => x.key.localeCompare(y.key)));
  releaseSmall.resolve();
  await eventually(() => observer.query("SELECT id FROM action_reports WHERE action_id=?", [b.actionID])[0] ?? false, "second original report admitted", 10000);
  const persisted = observer.query("SELECT report_json,report_value_id FROM action_reports WHERE id=?", [report.id as string])[0]!;
  assert.equal(persisted.report_json, "null"); assert.equal(typeof persisted.report_value_id, "string");
  await eventually(() => outputValidations > 0 && validationReads > 0, "referenced output validated via SDK", 10000).catch(error => {
    t.diagnostic(JSON.stringify({ traffic, nodeErrors, changedClaims, outputValidations, validationReads, validationJobs: observer.query("SELECT id,state,round_id FROM validation_jobs"),
      work: observer.query("SELECT kind,stage FROM work_items"), reports: observer.query("SELECT report_id,state FROM report_processing") })); throw error;
  });
  assert(reportFrames >= Math.ceil(Buffer.byteLength(large) / 65_536) + 1); assert.equal(droppedAck, true);
  await eventually(() => observer.query("SELECT action_id FROM facts WHERE action_id=?", [a.actionID])[0] ?? false, "large action settled", 10000);
  const receipt = observer.query("SELECT request_json FROM history WHERE operation_id=? AND type='report.observed'", [`report.observe:${report.id}`])[0];
  assert(receipt && typeof receipt.request_json === "string");
  const request = JSON.parse(receipt.request_json);
  assert.equal(request.version, "report-observation-ref-v1");
  assert.equal(request.reportID, report.id);
  assert.equal(request.reportValue.id, persisted.report_value_id);
  assert.deepEqual(request.reportFields, { result: "result", evidence: "evidence", measurements: "measurements", reported: "report" });
  assert.deepEqual(request.candidate, { kind: "report-result" });
  assert.equal(request.observation.result, null); assert.equal(request.observation.reported, null);
  assert.ok(Buffer.byteLength(receipt.request_json) < 10_000, "commit identity must not duplicate the referenced report payload");
  const actionStorage = observer.query("SELECT snapshot_json,snapshot_projection_id,outcome_json,outcome_projection_id FROM actions WHERE id=?", [a.actionID])[0]!;
  assert.ok(Buffer.byteLength(actionStorage.snapshot_json as string) < 10_000, "Action snapshot must not duplicate the original report");
  assert.equal(typeof actionStorage.snapshot_projection_id, "string");
  const factStorage = observer.query("SELECT outcome_projection_id FROM facts WHERE action_id=?", [a.actionID])[0]!;
  assert.equal(actionStorage.outcome_json, '{"kind":"succeeded"}');
  assert.equal(actionStorage.outcome_projection_id, factStorage.outcome_projection_id);
  assert.equal(request.outcomeProjectionID, actionStorage.outcome_projection_id);
  assert.match(request.outcomeDigest, /^[a-f0-9]{64}$/);
  await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [run.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "succeeded";
  }, "run completed with original effects", 10000);
  await worker.close({ timeoutMs: 1000 }); await client.close(); await service.close();
  service = await startCoordinator({ databasePath, authentication: auth,
    limits: { maxPayloadBytes: 10000, maxValueBytes: 512 * 1024, maxFrameBytes: 1_000_000, maxResponseBytes: 10000 },
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } }, { enableBoundReportTransfer: true });
  const recovered = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  try {
    const history = await recovered.client.getHistory({ subject: { kind: "action", actionID: a.actionID } });
    const observed = history.items.find(item => item.type === "action.observed"); assert(observed);
    const original = (observed.data as { observation: { attemptID: string; reported: { payload: { value: string } } } }).observation;
    assert.equal(original.attemptID, a.attemptID); assert.equal(original.reported.payload.value, large);
    assert.deepEqual((await recovered.client.getAction({ actionID: a.actionID })).outcome, { kind: "succeeded", value: large });
    assert.equal((await recovered.client.getRun({ runID: run.runID })).outcome?.kind, "succeeded");
    assert.equal(provider.records().effects.length, 2); assert.equal(provider.records().requests.length, 2);
    // Exercise real committed references, including terminal management and
    // stale diagnostic intake. No fixture bypasses the publication guards.
    const epoch = observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
    const snapshotStore = new SQLiteStore(databasePath, { coordinatorEpoch: epoch });
    try {
      const snapshotRow = snapshotStore.query("SELECT * FROM actions WHERE id=?", [a.actionID])[0]!;
      const originalSnapshot = await readActionSnapshot(snapshotStore, snapshotRow);
      assert.equal(snapshotRow.snapshot_json, "null");
      assert.deepEqual(originalSnapshot.outcome, { kind: "succeeded", value: large });
      const identity = { original: originalSnapshot.original, request: originalSnapshot.request };
      assert.deepEqual(await readActionReuseIdentity(snapshotStore, snapshotRow), identity);
      assert.deepEqual(await readActionReuseIdentity(snapshotStore, snapshotRow, true), identity);
      assert.throws(() => readInlineActionSnapshot(snapshotStore, snapshotRow), /requires asynchronous reading/);
      const { snapshot_projection_id: _missing, ...missingDiscriminator } = snapshotRow;
      await assert.rejects(readActionSnapshot(snapshotStore, missingDiscriminator));
      const actions = new ActionService(snapshotStore, { clock: { now: Date.now }, maxValueBytes: 512 * 1024, maxPayloadBytes: 10_000, canDispatchRun: () => true });
      const originalQuery = snapshotStore.query.bind(snapshotStore);
      const guard = t.mock.method(snapshotStore, "query", (sql: string, params?: Parameters<SQLiteStore["query"]>[1]) => {
        if (sql === "SELECT * FROM actions WHERE id=?") throw new Error("full Action snapshot must not be loaded for a terminal claim");
        return originalQuery(sql, params);
      });
      try {
        assert.throws(() => actions.prepareClaim(dispatchA.grant), (error: any) => error.info?.code === "EXECUTION_FENCED");
      } finally { guard.mock.restore(); }
      assert.deepEqual(actions.recordDiagnostic({ grant: dispatchA.grant, actionID: a.actionID, attemptID: a.attemptID,
        phase: "execute", diagnosticID: "late-reference-test", code: "POLICY_FAILED" }, true), { stored: true });
      assert.deepEqual(snapshotStore.query("SELECT * FROM actions WHERE id=?", [a.actionID])[0], snapshotRow);
      const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
      try {
        const recheck = { requestKey: "referenced-terminal-recheck", actionID: a.actionID, expectedRevision: originalSnapshot.revision, reason: "verify" };
        for (let retry = 0; retry < 2; retry++) await assert.rejects(admin.admin.recheckAction(recheck), (error: any) => error.info?.code === "ACTION_TERMINAL");
        assert.equal(snapshotStore.query("SELECT count(*) n FROM commands WHERE principal_id='admin' AND request_key=? AND status='rejected'", [recheck.requestKey])[0]!.n, 1);
        const resolve = { requestKey: "referenced-terminal-resolve", actionID: a.actionID, expectedRevision: originalSnapshot.revision,
          resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: null }, measurements: [] }, evidence: { reason: "terminal management check" } };
        for (let retry = 0; retry < 2; retry++) await assert.rejects(admin.admin.resolveAction(resolve), (error: any) => error.info?.code === "ACTION_TERMINAL");
      } finally { await admin.close(); }
      const cancelled = await recovered.client.requestCancel({ runID: run.runID, requestKey: "cancel-terminal", reason: "late cancellation" });
      assert.equal(cancelled.outcome?.kind, "succeeded");
      assert.deepEqual((await recovered.client.getAction({ actionID: a.actionID })).outcome, originalSnapshot.outcome);
      const listed = await recovered.client.listActions({ runID: run.runID });
      assert.deepEqual(listed.items.find(item => item.id === a.actionID)?.outcome, originalSnapshot.outcome);
      t.diagnostic(JSON.stringify({ snapshotBytes: Buffer.byteLength(snapshotRow.snapshot_json as string),
        snapshotProjectionBytes: Buffer.byteLength(snapshotStore.query("SELECT template_json FROM value_projections WHERE id=?", [snapshotRow.snapshot_projection_id as string])[0]!.template_json as string) }));
    } finally { snapshotStore.close(); }
    // Isolated corruption is a negative control: a stale or altered receipt
    // must never turn the compact outcome marker into a public business value.
    const corrupt = new DatabaseSync(databasePath);
    try {
      assert.throws(() => corrupt.prepare("UPDATE actions SET outcome_projection_id=NULL WHERE id=?").run(a.actionID));
      corrupt.exec("BEGIN IMMEDIATE; DROP TRIGGER history_no_update");
      corrupt.prepare("UPDATE history SET request_json=json_set(request_json,'$.outcomeDigest',?) WHERE operation_id=?").run("0".repeat(64), `report.observe:${report.id}`);
      corrupt.exec("CREATE TRIGGER history_no_update BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT, 'append-only history'); END; COMMIT");
    } finally { corrupt.close(); }
    await assert.rejects(recovered.client.getAction({ actionID: a.actionID }));
    assert.equal(provider.records().effects.length, 2);
  } finally { await recovered.close(); }
  t.diagnostic(JSON.stringify({ runID: run.runID, largeActionID: a.actionID, largeAttemptID: a.attemptID, smallActionID: b.actionID, smallAttemptID: b.attemptID,
    largeEpoch: dispatchA.grant.epoch, smallEpoch: dispatchB.grant.epoch, reportBytes: Buffer.byteLength(large), spoolSaveMs: save.ms,
    eventLoopMaxMs: lag.max / 1e6, eventLoopP99Ms: lag.percentile(99) / 1e6, smallRenewals: renewals.filter(item => item.actionID === b.actionID), providerEffects: provider.records().effects.length }));
});
