import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness, type AdvanceInput } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { readFrameInput, SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 split timeout history preserves original frame and deadline through active Core cold recovery", { timeout: 20_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-timeout-cold-")), databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory");
  const authentication = new StaticAuthentication(credentials), clock = new ManualClock(1_000);
  const nodeOptions = { clock, sessionTTLms: 20_000, assignmentTTLms: 5_000, heartbeatMs: 100, pollMs: 1 };
  let service = await startCoordinator({ databasePath, authentication, node: nodeOptions, limits: { maxResponseBytes: 2500, maxValueBytes: 120_000 } }, { enableBoundReportTransfer: true });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const originalCommit = SQLiteStore.prototype.commit, originalExec = DatabaseSync.prototype.exec, originalFinish = SQLiteStore.prototype.finishRecovery;
  let armed = false, lostResumeAck = false, recoveredResume = false;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind !== "core.resume" || !(batch.request && typeof batch.request === "object" && !Array.isArray(batch.request) && "inputRef" in batch.request))
      return originalCommit.call(this, batch);
    armed = true;
    try { return originalCommit.call(this, batch); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (armed && sql === "COMMIT" && !lostResumeAck) { lostResumeAck = true; originalExec.call(this, sql); throw new Error("lost referenced Core resume acknowledgement"); }
    return originalExec.call(this, sql);
  });
  t.mock.method(SQLiteStore.prototype, "finishRecovery", function(this: SQLiteStore) {
    const result = originalFinish.call(this); if (lostResumeAck) recoveredResume = true; return result;
  });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 }, reportSpool: { directory: join(directory, "node"), maxBytes: 40 * 1024 * 1024 } });
  let release!: () => void, held = false, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    calls++; if (input === "hold") { held = true; await gate; }
    provider.apply(context.actionID, "performed");
    if (input === "large") return { payload: { kind: "succeeded", value: "值".repeat(30_000) }, evidence: null, measurements: [] };
    return { payload: { kind: "failed", error: { code: "EXPECTED", message: "m".repeat(150), details: null } }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "unexpected-old-driver" }, remainingActions: "cancel" };
    const actions = Array.from({ length: 8 }, (_, index) => ({ key: `item-${index}`, kind: "capacity" as const, target: capacityRef, input: index === 0 ? "large" : index === 7 ? "hold" : null, config: null }));
    return { kind: "dispatch", continuation: { entry: "after-timeout", state: null }, actions, wait: { all: actions.map(action => action.key), timeoutMs: 500 } };
  } });
  let replacement: Awaited<ReturnType<typeof connectHarness>> | undefined, after: Awaited<ReturnType<typeof connectHarness>> | undefined;
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "split-timeout-cold", agent: agentRef, input: null, config: null });
    const waiting = await eventually(() => {
      const row = observer.query("SELECT * FROM waits WHERE run_id=?", [receipt.runID])[0];
      return row && held && observer.query("SELECT id FROM facts WHERE run_id=?", [receipt.runID]).length === 7 ? row : false;
    }, "seven facts and one held Capacity");
    const referenced = observer.query(`SELECT a.id action_id,r.id report_id,r.attempt_id,r.report_value_id,f.id fact_id,f.outcome_projection_id
      FROM actions a JOIN action_reports r ON r.action_id=a.id JOIN facts f ON f.action_id=a.id WHERE a.run_id=? AND a.action_key='item-0'`, [receipt.runID])[0]!;
    assert.equal(typeof referenced.report_value_id, "string"); assert.equal(typeof referenced.outcome_projection_id, "string");
    assert.equal(provider.records().effects.filter(effect => effect.key === referenced.action_id).length, 1);
    const deadline = waiting.deadline_at as number; assert.equal(deadline, 1500);
    clock.advance(deadline - clock.now());
    const event = await eventually(() => observer.query("SELECT * FROM history WHERE subject_id=? AND type='wait.resolved'", [receipt.runID])[0], "timeout resolution");
    const summary = JSON.parse(event.data_json as string);
    assert.equal(summary.winner, "timeout"); assert.equal(summary.representation, "events");
    assert.equal(summary.factCount, 7); assert.equal(summary.pendingCount, 1);
    const waitReceipt = observer.query("SELECT request_json,data_json,result_json FROM history WHERE operation_id=?", [`wait.resolve:${waiting.id}:timeout`])[0]!;
    const witness = JSON.parse(waitReceipt.request_json as string);
    assert.equal(witness.encoding, "wait-fact-witness-v2");
    assert.equal(witness.waitID, waiting.id); assert.equal(witness.winner, "timeout");
    assert.deepEqual(witness.pendingActionKeys, ["item-7"]);
    assert.equal(waitReceipt.data_json, "null"); assert.equal(waitReceipt.result_json, "null");
    assert.equal(witness.facts.length, 7);
    assert.equal(witness.eventProjectionIDs.filter((id: unknown) => typeof id === "string").length, 1);
    const factHistory = observer.query("SELECT data_json,data_projection_id FROM history WHERE subject_id=? AND type='wait.fact' AND data_projection_id IS NOT NULL", [receipt.runID]);
    assert.equal(factHistory.length, 1); assert.equal(factHistory[0]!.data_json, "null");
    for (const fact of witness.facts) {
      const saved = observer.query("SELECT f.outcome_json,f.action_id,a.action_key FROM facts f JOIN actions a ON a.id=f.action_id WHERE f.id=? AND f.run_id=?", [fact.factID, receipt.runID])[0]!;
      assert.equal(fact.actionID, saved.action_id); assert.equal(fact.actionKey, saved.action_key);
      const encodedOutcome = fact.actionID === referenced.action_id ? JSON.stringify({ kind: "succeeded", value: "值".repeat(30_000) }) : saved.outcome_json as string;
      assert.equal(fact.length, Buffer.byteLength(encodedOutcome));
      assert.equal(fact.digest, createHash("sha256").update(encodedOutcome).digest("hex"));
    }
    assert.equal((waitReceipt.request_json as string).includes("m".repeat(150)), false);
    const frame = await eventually(() => observer.query("SELECT * FROM frames WHERE run_id=? AND number=2", [receipt.runID])[0], "original resumed frame");
    await eventually(() => recoveredResume, "original referenced Core resume recovers its lost acknowledgement");
    assert.equal(frame.input_encoding, "wait-ref-v1");
    assert.equal((frame.input_json as string).includes("m".repeat(150)), false);
    assert.equal((frame.input_json as string).includes("值".repeat(30_000)), false);
    const frameReceipt = observer.query("SELECT type,request_json FROM history WHERE operation_id=?", [frame.input_operation_id as string])[0]!;
    assert.equal(frameReceipt.type, "core.resume"); assert.equal((frameReceipt.request_json as string).includes("m".repeat(150)), false);
    assert.equal((frameReceipt.request_json as string).includes("值".repeat(30_000)), false);
    const reader = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
    let input: AdvanceInput;
    try { input = await readFrameInput(reader, frame); } finally { reader.close(); }
    assert.equal(input.wake.kind, "timeout");
    if (input.wake.kind !== "timeout") throw new Error("Expected timeout");
    assert.equal(input.wake.facts.length, 7); assert.deepEqual(input.wake.pendingActionKeys, ["item-7"]);
    assert.equal(input.wake.facts.find(fact => fact.id === referenced.fact_id)?.outcome.kind, "succeeded");
    assert.deepEqual(input.wake.facts.find(fact => fact.id === referenced.fact_id)?.outcome, { kind: "succeeded", value: "值".repeat(30_000) });
    const originalCore = JSON.parse(observer.query("SELECT core_json FROM runs WHERE id=?", [receipt.runID])[0]!.core_json as string);
    assert.equal(originalCore.state, "resumed");
    const beforeEffects = provider.records(); assert.equal(beforeEffects.effects.length, 7); assert.equal(calls, 8);
    await service.close();
    service = await startCoordinator({ databasePath, authentication, node: nodeOptions, limits: { maxResponseBytes: 10000, maxValueBytes: 120_000 } }, { enableBoundReportTransfer: true });
    replacement = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
    after = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
    const recovered = replacement.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    let recoveredInput: AdvanceInput | undefined;
    recovered.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(current) {
      recoveredInput = structuredClone(current); return { kind: "complete", outcome: { kind: "succeeded", value: "recovered" }, remainingActions: "cancel" };
    } });
    await recovered.start();
    await eventually(() => recoveredInput ?? false, "same frame runs after cold recovery");
    assert.deepEqual(recoveredInput, input);
    const driver = observer.query("SELECT input_json,input_encoding,assignment_json,assignment_encoding FROM driver_jobs WHERE id=?", [frame.id as string])[0]!;
    assert.equal(driver.input_encoding, "frame-ref-v1"); assert.equal(driver.input_json, "null");
    assert.equal(driver.assignment_encoding, "frame-ref-v1"); assert.equal((driver.assignment_json as string).includes("值".repeat(30_000)), false);
    const claim = observer.query("SELECT result_json FROM history WHERE type='validation.claimed' AND json_extract(result_json,'$.assignment.frameID')=?", [frame.id as string]);
    assert.ok(claim.length > 0); assert.ok(claim.every(item => !(item.result_json as string).includes("值".repeat(30_000))));
    const driverReceipt = await eventually(() => observer.query("SELECT request_json FROM history WHERE type='driver.reported' AND subject_id=?", [frame.id as string])[0] ?? false, "referenced Driver report committed");
    assert.equal((driverReceipt.request_json as string).includes("值".repeat(30_000)), false);
    const currentFrame = observer.query("SELECT * FROM frames WHERE run_id=? AND number=2", [receipt.runID])[0]!;
    assert.equal(currentFrame.id, frame.id); assert.equal(currentFrame.input_json, frame.input_json);
    const wait = observer.query("SELECT * FROM waits WHERE id=?", [waiting.id as string])[0]!;
    assert.equal(wait.deadline_at, deadline); assert.equal(wait.wake_json, waitReceipt.request_json);
    assert.deepEqual(witness.facts.map((item: { factID: string }) => item.factID), input.wake.facts.map(fact => fact.id));
    const proof = observer.query("SELECT request_json FROM history WHERE subject_id=? AND type='core.recovery_suspend'", [receipt.runID])[0]!;
    assert.deepEqual(JSON.parse(proof.request_json as string).proposal.before, originalCore);
    const facts = observer.query("SELECT id,action_id FROM facts WHERE run_id=? ORDER BY id", [receipt.runID]);
    assert.equal(facts.length, 7); assert.equal(provider.records().effects.length, 7); assert.equal(calls, 8);
    const history = []; let cursor: string | undefined, projectedCursor: string | undefined;
    do { const before = cursor; const page = await after.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 1, ...(cursor ? { cursor } : {}) });
      if (page.items[0]?.type === "wait.fact" && (page.items[0].data as { fact: { id: string } }).fact.id === referenced.fact_id) projectedCursor = before;
      history.push(...page.items); cursor = page.nextCursor ?? undefined; } while (cursor);
    const factEvents = history.filter(item => item.type === "wait.fact" && (item.data as { waitID: string }).waitID === waiting.id);
    const pending = history.filter(item => item.type === "wait.pending" && (item.data as { waitID: string }).waitID === waiting.id);
    assert.deepEqual(factEvents.map(item => (item.data as { fact: unknown }).fact), input.wake.facts);
    assert.deepEqual(pending.map(item => (item.data as { actionKey: string }).actionKey), input.wake.pendingActionKeys);
    assert(projectedCursor);
    authentication.replace(credentials.map(entry => entry.token === "alice-token" ? { ...entry,
      grant: { ...entry.grant, definitions: entry.grant.definitions.filter(definition => definition.id !== capacityRef.id) } } : entry));
    await assert.rejects(after.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 1, cursor: projectedCursor }),
      error => !!error && typeof error === "object" && "info" in error && (error.info as { code?: string }).code === "FORBIDDEN");
    authentication.replace(credentials);
    const oversizedColumns: Array<{ table: string; column: string; maxBytes: number }> = [];
    for (const table of observer.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
      if (typeof table.name !== "string" || !/^[a-z_]+$/.test(table.name)) throw new Error("Unexpected table name");
      for (const column of observer.query("SELECT name FROM pragma_table_info(?) WHERE upper(type)='TEXT'", [table.name])) {
        if (typeof column.name !== "string" || !/^[a-z_]+$/.test(column.name)) throw new Error("Unexpected column name");
        const maxBytes = observer.query(`SELECT COALESCE(MAX(length(CAST(\"${column.name}\" AS BLOB))),0) n FROM \"${table.name}\"`)[0]!.n as number;
        if (maxBytes > 65_536) oversizedColumns.push({ table: table.name, column: column.name, maxBytes });
      }
    }
    console.log("T20_TIMEOUT_COLD", JSON.stringify({ runID: receipt.runID, waitID: waiting.id, deadline, frameID: frame.id,
      reportID: referenced.report_id, attemptID: referenced.attempt_id, facts, pending: input.wake.pendingActionKeys,
      effects: beforeEffects.effects.map(effect => ({ id: effect.id, key: effect.key })), executeCalls: calls, lostResumeAck, recoveredResume, oversizedColumns,
      oversizedHistory: observer.query("SELECT type,operation_id,length(CAST(request_json AS BLOB)) bytes FROM history WHERE length(CAST(request_json AS BLOB))>65536 ORDER BY sequence") }));
    if (process.env.HARNESS_REQUIRE_BOUNDED_VALUE_ROWS === "1") assert.deepEqual(oversizedColumns, [], "the 64 KiB text-value acceptance gate is not closed");
  } finally { release(); await replacement?.close(); await after?.close(); await worker.close(); await client.close(); observer.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});
