import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { copyJson, harnessError } from "../src/contract/index.js";
import { readTransitionRequest, SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const fault of ["none", "before", "after", "restart-prepared", "resume-no-policy", "legacy-rewrite"] as const) test(`dispatch evidence reuses prepared sources / ${fault}`, { timeout: 30000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory", "admin.resumeRun");
  credentials[0]!.grant.roles.push("admin"); credentials[0]!.grant.managedPrincipalIDs = ["alice"]; f.auth.replace(credentials);
  const hasPolicy = fault !== "resume-no-policy";
  let worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  let client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const commit = SQLiteStore.prototype.commit, exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false, drivers = 0, childDrivers = 0, rewrites = 0, held = false, restarted = false;
  const failures = new Map<string, string>(), executed: string[] = [];
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    const fail = sql === "COMMIT" && armed;
    if (fail) { armed = false; injected = true; }
    if (fail && fault === "before") throw new Error("dispatch COMMIT not sent");
    exec.call(this, sql);
    if (fail && fault === "after") throw new Error("dispatch COMMIT reply lost");
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind === "core.suspend" && (fault === "restart-prepared" || fault === "resume-no-policy") && !restarted) {
      held = true; throw harnessError("REVISION_CONFLICT", "Hold prepared dispatch before coordinator restart");
    }
    if (batch.kind === "core.suspend" && (fault === "before" || fault === "after") && !injected) armed = true;
    // Seed the legacy single-job representation through its original atomic boundary.
    if (fault === "legacy-rewrite" && batch.kind === "run.candidate") {
      let replaced = false;
      batch = { ...batch, writes: batch.writes.flatMap(write => {
        const binding = write.params[2] as { json?: Record<string, unknown> } | undefined;
        if (!write.sql.startsWith("INSERT INTO validation_jobs") || binding?.json?.phase !== "rewrite") return [write];
        if (replaced) return []; replaced = true;
        const context = binding.json.context as Record<string, unknown>;
        const { decisionBinding: _binding, ...legacyContext } = context;
        const payload = { ...binding.json, value: actions, context: { ...legacyContext, decision: dispatchDecision() } };
        return [{ ...write, params: [write.params[0]!, write.params[1]!, { json: copyJson(payload) }, write.params[3]!] }];
      }) };
    }
    const release = setWholeJsonLimitForTest(131_072);
    try { return commit.call(this, batch); } catch (error) { failures.set(batch.kind, String(error)); throw error; }
    finally { release(); }
  });
  const payload = "x".repeat(fault === "legacy-rewrite" ? 3072 : 22_000);
  const actions = Array.from({ length: 8 }, (_, i) => ({ key: `a${i}`, kind: i % 2 ? "agent" as const : "capacity" as const,
    target: i % 2 ? agentRef : capacityRef, input: { i, payload }, config: null }));
  const dispatchDecision = () => ({ kind: "dispatch" as const, continuation: { entry: "done", state: null }, actions, wait: { all: actions.map(action => action.key) } });
  const policyRef = { id: "test.policy", version: "1" };
  function makeNode(session: typeof worker) {
    const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 2, actions: 2 }, policies: hasPolicy ? [{ ref: policyRef, config: null }] : [] });
    node.registerPolicy({ ref: policyRef, rewrite(request) { rewrites++; return { ...request, config: { rewritten: true } }; },
      authorize(request) { return (request.config as { rewritten?: boolean })?.rewritten === true; } });
    node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
      assert.equal((input as { payload: string }).payload, payload); executed.push(context.actionID);
      return { payload: { kind: "succeeded", value: true }, evidence: { received: true }, measurements: [] };
    } }, { create() { return {}; } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
      if (input.run.parentActionID !== null) { childDrivers++; assert.equal((input.run.input as { payload: string }).payload, payload);
        return { kind: "complete", outcome: { kind: "succeeded", value: true }, remainingActions: "cancel" }; }
      drivers++;
      if (input.wake.kind === "start") return dispatchDecision();
      assert.equal(input.wake.facts.length, 8);
      return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    } });
    return node;
  }
  const node = makeNode(worker);
  await node.start();
  const receipt = await client.client.submit({ requestKey: "batch-dispatch", agent: agentRef, input: null, config: null });
  if (fault === "restart-prepared") {
    await eventually(() => held, "prepared dispatch held");
    await worker.close(); await f.restart(); restarted = true;
    worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    await makeNode(worker).start();
  }
  if (fault === "resume-no-policy") {
    await eventually(() => held, "prepared dispatch held without policies");
    const round = f.observer.query("SELECT r.* FROM prepare_rounds r JOIN frames f ON f.id=r.owner_id WHERE f.run_id=? AND r.phase='dispatch'", [receipt.runID])[0]!;
    f.clock.advance((round.deadline_at as number) - f.clock.now());
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked || false; }, "preparation expired");
    const before = await client.client.getRun({ runID: receipt.runID });
    assert.equal(before.blocked?.code, "VERSION_UNAVAILABLE"); restarted = true;
    await client.admin.resumeRun({ runID: receipt.runID, requestKey: "resume-dispatch", expectedRevision: before.revision, evidence: { reason: "retry preparation" } });
  }
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "batch completed", 15000)
    .catch(error => { t.diagnostic(JSON.stringify({ failures: [...failures], recovery: f.inspectRecovery(), work: f.observer.query("SELECT stage FROM work_items WHERE kind='run'") })); throw error; });
  assert.deepEqual((await client.client.getRun({ runID: receipt.runID })).outcome, { kind: "succeeded", value: "done" });
  const decisionHistory = f.observer.query("SELECT data_json FROM history WHERE type='run.decision_committed' AND subject_id=? ORDER BY sequence LIMIT 1", [receipt.runID])[0]!;
  assert.ok(Buffer.byteLength(decisionHistory.data_json as string) < 1024);
  const original = f.observer.query("SELECT operation_id,request_json FROM history WHERE type='core.suspend' AND subject_id=?", [receipt.runID]);
  assert.equal(original.length, 1); assert.ok(Buffer.byteLength(original[0]!.request_json as string) < 32_768);
  const origin = f.observer.query("SELECT c.decision_json,j.report_json FROM frame_candidates c JOIN driver_jobs j ON j.id=c.frame_id JOIN frames f ON f.id=c.frame_id WHERE f.run_id=? AND f.number=1", [receipt.runID])[0]!;
  assert.equal(origin.decision_json, origin.report_json);
  assert.ok(Buffer.byteLength(origin.report_json as string) < 4096);
  assert.equal(JSON.parse(origin.report_json as string).encoding, "driver-conclusion-ref-v1");
  assert.equal(JSON.parse(original[0]!.request_json as string).encoding, "core-dispatch-ref-v1");
  const recovered = readTransitionRequest<{ decision: { actions: unknown }; actions: unknown[]; children: unknown[] }>(f.observer, receipt.runID, original[0]!.request_json);
  assert.deepEqual(recovered.decision.actions, actions); assert.equal(recovered.actions.length, 8); assert.equal(recovered.children.length, 4);
  const preparation = f.observer.query("SELECT p.* FROM dispatch_preparations p JOIN frames f ON f.id=p.frame_id WHERE f.run_id=?", [receipt.runID])[0]!;
  for (const field of ["original_json", "rewritten_json", "resolved_json"]) assert.ok(Buffer.byteLength(preparation[field] as string) < 8192, `${field} must retain bounded source metadata`);
  const validations = f.observer.query("SELECT j.payload_json FROM validation_jobs j JOIN prepare_rounds r ON r.id=j.round_id JOIN frames f ON f.id=r.owner_id WHERE f.run_id=? AND r.phase='dispatch'", [receipt.runID]);
  assert.equal(validations.length, fault === "legacy-rewrite" ? 9 : 16);
  for (const validation of validations) {
    const payload = JSON.parse(validation.payload_json as string);
    if (fault === "legacy-rewrite" && payload.phase === "rewrite") { assert.equal(payload.value.length, 8); continue; }
    assert.equal(payload.context.decision, undefined, "preparation must not repeat the complete batch decision");
    assert.equal(payload.context.decisionBinding.encoding, "dispatch-originals-v1");
    if (payload.phase === "admission") assert.ok(Buffer.byteLength(validation.payload_json as string) < 100_000);
    if (payload.phase === "rewrite") assert.equal(payload.value.length, 1, "each rewrite job receives one original Action");
  }
  assert.equal(rewrites, hasPolicy ? 8 : 0);
  t.diagnostic(JSON.stringify({ requestBytes: Buffer.byteLength(original[0]!.request_json as string), preparationBytes: ["original_json", "rewritten_json", "resolved_json"].map(field => Buffer.byteLength(preparation[field] as string)), maxAdmissionBytes: Math.max(...validations
    .filter(row => JSON.parse(row.payload_json as string).phase === "admission").map(row => Buffer.byteLength(row.payload_json as string))) }));
  assert.equal(injected, fault === "before" || fault === "after"); assert.equal(drivers, 2); assert.equal(childDrivers, 4);
  assert.equal(executed.length, 4); assert.equal(new Set(executed).size, 4);
  const history = await client.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 100 });
  const data = history.items.find(item => item.type === "run.decision_committed")!.data as { decision: { actions: unknown } };
  assert.deepEqual(data.decision.actions, actions);
  await worker.close();
  const query = SQLiteStore.prototype.query;
  const tamper = t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, ...args: Parameters<SQLiteStore["query"]>) {
    const rows = query.apply(this, args);
    if (this === f.observer && args[0].includes("SELECT payload_json,report_json FROM validation_jobs")) return rows.map(row => {
      const payload = JSON.parse(row.payload_json as string);
      if (payload.context.decisionBinding) payload.context.decisionBinding.digest = "0".repeat(64);
      else payload.context.decision.actions[0].input = { changed: true };
      return { ...row, payload_json: JSON.stringify(payload) };
    });
    return rows;
  });
  assert.throws(() => readTransitionRequest(f.observer, receipt.runID, original[0]!.request_json), /Invalid dispatch (request|preparation) source/);
  tamper.mock.restore();
  await f.restart();
  const reopened = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual((await reopened.client.getRun({ runID: receipt.runID })).outcome, { kind: "succeeded", value: "done" });
});
