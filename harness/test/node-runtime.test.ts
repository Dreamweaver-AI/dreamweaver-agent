import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createHarnessNode } from "../src/capacity/index.js";
import {
  HarnessError, harnessError, canonicalJson, type AgentDriver, type CapacityDefinition, type NodeCall,
  type NodeRPCMap, type NodeSession, type ValidationAssignment,
} from "../src/contract/index.js";

const ref = { id: "test.fixed", version: "1" };
const agent = (): AgentDriver => ({ ref, validateInput() {}, validateOutput() {}, advance() { throw new Error("advance must not run"); } });
const capacity = (): CapacityDefinition => ({ ref, validateInput() {}, validateOutput() {}, async execute() { throw new Error("execute must not run"); }, async reconcile() { throw new Error("reconcile must not run"); } });
const options = () => ({ nodeID: "local-test", concurrency: { runs: 1, actions: 1 } });
const code = (expected: string) => (value: unknown) => value instanceof HarnessError && value.info.code === expected;
function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }
function environment(call?: NodeCall) {
  const session: NodeSession = { nodeID: "local-test", incarnation: "fixture", expiresAt: 20_000, serverTime: 1_000, heartbeatMs: 10_000, pollMs: 1 };
  return { binding: { domainID: "domain", principalID: "worker" }, maxValueBytes: 262_144,
    call: call ?? (async (method, params) => method === "register" ? { ...session, ...params } : method === "claim" ? { assignment: null } : { stopped: true }) as NodeCall };
}

test("claim retry keeps availability fixed when an active Driver finishes after a lost response", { timeout: 5000 }, async t => {
  const finish = deferred<void>(), reported = deferred<void>();
  const replayed = deferred<NodeRPCMap["claim"]["params"]>(), fresh = deferred<NodeRPCMap["claim"]["params"]>();
  const trace: unknown[] = [];
  let calls = 0, original: NodeRPCMap["claim"]["params"] | undefined;
  const call = (async (method, params) => {
    trace.push(method);
    if (method === "register" || method === "renew") return { ...params, expiresAt: 20000, serverTime: 1000, heartbeatMs: 10000, pollMs: 1 };
    if (method === "claim") {
      const request = params as NodeRPCMap["claim"]["params"];
      if (++calls === 1) return { assignment: { ...request, driver: true, jobID: "driver", runID: "run", principalID: "alice",
        assignmentID: "driver-assignment", assignmentEpoch: 1, deadlineAt: 10000, leaseTTLms: 10000,
        lease: { kind: "run", subjectID: "run", nodeID: request.nodeID, workerPrincipalID: "worker", incarnation: request.incarnation,
          epoch: 1, expiresAt: 11000, attemptID: null, attemptNumber: null },
        input: { run: { agent: ref, parentActionID: null }, frameID: "frame", continuation: { entry: "start", state: null }, wake: { kind: "start" } } } };
      if (calls === 2) {
        original = structuredClone(request);
        finish.resolve(); await reported.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
        throw harnessError("TRANSPORT_UNCERTAIN", "claim committed but reply lost");
      }
      if (calls === 3) replayed.resolve(structuredClone(request));
      else fresh.resolve(structuredClone(request));
      return { assignment: null };
    }
    if (method === "report") { reported.resolve(); return { conclusion: (params as NodeRPCMap["report"]["params"]).conclusion }; }
    if (method === "quiesce") return { quiesced: true };
    if (method === "unregister") return { stopped: true };
    throw new Error(`unexpected ${method}`);
  }) as NodeCall;
  const node = createHarnessNode({ ...options(), onError: error => trace.push(error) }, environment(call));
  t.after(async () => { if (calls < 3) t.diagnostic(JSON.stringify(trace)); finish.resolve(); await node.stop({ mode: "interrupt", timeoutMs: 100 }); });
  node.registerAgent({ ...agent(), async advance() { await finish.promise; return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start();
  const retry = await replayed.promise;
  assert.equal(original?.runAvailable, false);
  assert.deepEqual(retry, original, "same request key must not recalculate availability");
  const next = await fresh.promise;
  assert.notEqual(next.claimRequestID, original.claimRequestID);
  assert.equal(next.runAvailable, true, "a new claim may use the released slot");
});

test("node assembly checks fixed definitions, dependency factories and required selected policies", async () => {
  const node = createHarnessNode({ ...options(), policies: [{ ref: { id: "p", version: "1" }, config: { strict: true } }] }, environment());
  assert.throws(() => node.registerAgent({ ...agent(), advance: undefined } as unknown as AgentDriver), code("INVALID_ARGUMENT"));
  assert.throws(() => node.registerCapacity(capacity(), undefined as never), code("INVALID_ARGUMENT"));
  node.registerAgent(agent());
  assert.throws(() => node.registerAgent(agent()), code("DUPLICATE_DEFINITION"));
  node.registerCapacity(capacity(), { create() { throw new Error("pure validation must not create dependencies"); } });
  assert.throws(() => node.registerCapacity(capacity(), { create: () => null }), code("DUPLICATE_DEFINITION"));
  await assert.rejects(node.start(), code("VERSION_UNAVAILABLE"));
  node.registerPolicy({ ref: { id: "p", version: "1" } });
  assert.throws(() => node.registerPolicy({ ref: { id: "p", version: "1" } }), code("DUPLICATE_DEFINITION"));
  await node.start();
  assert.throws(() => node.registerAgent({ ...agent(), ref: { ...ref, version: "2" } }), code("NODE_STATE_INVALID"));
  assert.throws(() => node.start(), code("NODE_STATE_INVALID"));
  assert.deepEqual(await node.stop({ mode: "drain", timeoutMs: 100 }), { stopped: true, remainingRunIDs: [], remainingActionIDs: [] });
  assert.throws(() => node.start(), code("NODE_STATE_INVALID"));
  assert.deepEqual(await node.stop({ mode: "interrupt", timeoutMs: 100 }), { stopped: true, remainingRunIDs: [], remainingActionIDs: [] });
});

test("pure node work selects the registered fixed callback and preserves the full assignment against callback mutations", async () => {
  const report = deferred<NodeRPCMap["report"]["params"]>();
  let received = false, released = false, claimed = false;
  const source = { deep: { text: "original", list: [1, 2] } };
  let registration: NodeRPCMap["register"]["params"] | undefined;
  const call = (async (method, params) => {
    if (method === "register") {
      registration = params as NodeRPCMap["register"]["params"];
      return { ...registration, expiresAt: 20_000, serverTime: 1_000, heartbeatMs: 10_000, pollMs: 1 };
    }
    if (method === "claim") {
      if (claimed) return { assignment: null };
      claimed = true;
      const identity = params as NodeRPCMap["claim"]["params"];
      const assignment: ValidationAssignment = { ...identity, jobID: "job", roundID: "round", assignmentID: "assignment", assignmentEpoch: 1,
        deadlineAt: 5_000, roundDeadlineAt: 10_000,
        payload: { kind: "agent", ref, phase: "input", value: structuredClone(source), config: { mode: "full" }, principalID: "alice", operation: "client.submit", context: { requestKey: "submit", original: source } } };
      return { assignment };
    }
    if (method === "report") { report.resolve(params as NodeRPCMap["report"]["params"]); return { conclusion: (params as NodeRPCMap["report"]["params"]).conclusion }; }
    if (method === "unregister") { released = true; return { stopped: true }; }
    throw new Error("unexpected renewal");
  }) as NodeCall;
  const node = createHarnessNode(options(), environment(call));
  const originalRef = { ...ref };
  node.registerAgent({ ...agent(), ref: originalRef, validateInput(value) {
    received = true;
    assert.deepEqual(value, source);
    (value as { deep: { text: string } }).deep.text = "mutated";
  } });
  node.registerAgent({ ...agent(), ref: { ...ref, version: "2" }, validateInput() { throw new Error("wrong version"); } });
  originalRef.version = "changed-after-registration";
  node.registerCapacity(capacity(), { create() { throw new Error("must not create dependencies"); }, dispose() { throw new Error("no dependencies to dispose"); } });
  await node.start();
  const result = await report.promise;
  assert.equal(received, true);
  assert(!("driver" in result.assignment) && !("finalize" in result.assignment) && !("start" in result.assignment) && !("action" in result.assignment) && !("wake" in result.assignment));
  assert.deepEqual(result.assignment.payload.value, source);
  assert.equal(result.assignment.payload.principalID, "alice");
  assert.deepEqual(result.assignment.payload.context, { requestKey: "submit", original: source });
  assert.deepEqual(result.assignment.payload.ref, ref);
  assert.deepEqual(result.conclusion, { valid: true, issue: null });
  assert.deepEqual(registration?.definitions.map(definition => [definition.kind, definition.ref.version]), [["agent", "1"], ["agent", "2"], ["capacity", "1"]]);
  await node.stop({ mode: "interrupt", timeoutMs: 100 });
  assert.equal(released, true);
});

test("uncertain claims retry the same request identity and reports reuse the real rejection", async () => {
  const reported = deferred<NodeRPCMap["report"]["params"]>();
  const claims: string[] = [], reports: NodeRPCMap["report"]["params"][] = [];
  let firstClaim = true, firstReport = true;
  const call = (async (method, params) => {
    if (method === "register") return { ...params, expiresAt: 20_000, serverTime: 1_000, heartbeatMs: 10_000, pollMs: 1 };
    if (method === "unregister") return { stopped: true };
    if (method === "claim") {
      const request = params as NodeRPCMap["claim"]["params"];
      claims.push(request.claimRequestID);
      if (firstClaim) { firstClaim = false; throw harnessError("TRANSPORT_UNCERTAIN", "lost receipt"); }
      if (reports.length) return { assignment: null };
      return { assignment: { nodeID: request.nodeID, incarnation: request.incarnation, jobID: "job", roundID: "round", assignmentID: "assignment", assignmentEpoch: 1,
        deadlineAt: 5_000, roundDeadlineAt: 10_000, payload: { kind: "capacity", ref, phase: "output", value: "invalid", config: null, principalID: "alice", operation: "admin.resolveAction", context: { wholeReport: true } } } };
    }
    if (method === "report") {
      const request = params as NodeRPCMap["report"]["params"];
      reports.push(structuredClone(request));
      if (firstReport) { firstReport = false; throw harnessError("TRANSPORT_UNCERTAIN", "lost report receipt"); }
      reported.resolve(request);
      return { conclusion: request.conclusion };
    }
    throw new Error("unexpected renewal");
  }) as NodeCall;
  const node = createHarnessNode(options(), environment(call));
  node.registerCapacity({ ...capacity(), validateOutput() { throw new Error("secret credential must not be copied to durable issue"); } }, { create: () => null });
  await node.start();
  const result = await reported.promise;
  assert.equal(claims[0], claims[1]);
  assert.deepEqual(reports[0], reports[1]);
  assert("valid" in result.conclusion);
  assert.equal(result.conclusion.valid, false);
  assert.equal(result.conclusion.issue?.code, "OUTPUT_VALIDATION_FAILED");
  assert.doesNotMatch(JSON.stringify(result.conclusion), /secret credential/);
  await node.stop({ mode: "interrupt", timeoutMs: 100 });
});

test("a returned asynchronous validator remains unfinished until its promise actually exits", async () => {
  const pending = deferred<void>(), report = deferred<void>();
  let claimed = false;
  const call = (async (method, params) => {
    if (method === "register") return { ...params, expiresAt: 20_000, serverTime: 1_000, heartbeatMs: 10_000, pollMs: 1 };
    if (method === "unregister") return { stopped: true };
    if (method === "claim") {
      if (claimed) return { assignment: null };
      claimed = true;
      return { assignment: { ...(params as NodeRPCMap["claim"]["params"]), jobID: "job", roundID: "round", assignmentID: "assignment", assignmentEpoch: 1,
        deadlineAt: 5_000, roundDeadlineAt: 10_000, payload: { kind: "agent", ref, phase: "input", value: null, config: null,
          principalID: "alice", operation: "client.submit", context: null } } };
    }
    if (method === "report") {
      const request = params as NodeRPCMap["report"]["params"];
      assert("valid" in request.conclusion);
      assert.equal(request.conclusion.valid, false);
      report.resolve();
      return { conclusion: request.conclusion };
    }
    throw new Error("unexpected renewal");
  }) as NodeCall;
  const node = createHarnessNode(options(), environment(call));
  node.registerAgent({ ...agent(), validateInput: () => pending.promise });
  await node.start();
  await report.promise;
  const stoppedAt = performance.now();
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 5 })).stopped, false);
  assert(performance.now() - stoppedAt < 500);
  pending.resolve();
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 100 })).stopped, true);
});

for (const scenario of ["success", "invalid-output", "failure", "tampered"] as const) test(`operator report validation binds original command and uses fixed policy: ${scenario}`, async () => {
  const reported = deferred<NodeRPCMap["report"]["params"]>();
  const policyRef = { id: "test.operator-policy", version: "1" };
  const prepared = { key: "one", kind: "capacity" as const, target: ref, input: "fixed", config: null, policies: [{ ref: policyRef, config: { mode: "strict" } }] };
  const result = scenario === "failure" ? { kind: "failed", error: { code: "FAILED", message: "known failure", details: null } } : { kind: "succeeded", value: "value" };
  const command = { requestKey: "operator-request", actionID: "action", expectedRevision: 4, resolution: { kind: "settle", result, measurements: [] }, evidence: { receipt: "provider" } };
  const report = { payload: result, evidence: command.evidence, measurements: [] };
  const call = (async (method, params) => {
    if (method === "register") return { ...params, expiresAt: 20_000, serverTime: 1_000, heartbeatMs: 10_000, pollMs: 1 };
    if (method === "claim") {
      if (claimed) return { assignment: null };
      claimed = true;
      return { assignment: { ...(params as NodeRPCMap["claim"]["params"]), jobID: "job", roundID: "round", assignmentID: "assignment", assignmentEpoch: 1,
        deadlineAt: 5_000, roundDeadlineAt: 10_000, payload: { kind: "capacity", ref, phase: "report-output", value: result.kind === "succeeded" ? result.value : null, config: null,
          principalID: "admin", operation: "admin.resolveAction", context: { domainID: "domain", rootID: "root", runID: "run", frameID: "frame", actionID: "action", reportID: "operator-report",
            reportPhase: "operator", ownerPrincipalID: "alice", command, prepared, policies: prepared.policies,
            originalReport: scenario === "tampered" ? { ...report, evidence: { receipt: "changed" } } : report } } } };
    }
    if (method === "verifyValidation") return { valid: true };
    if (method === "report") { reported.resolve(params as NodeRPCMap["report"]["params"]); return { conclusion: (params as NodeRPCMap["report"]["params"]).conclusion }; }
    if (method === "unregister") return { stopped: true };
    throw new Error("unexpected call");
  }) as NodeCall;
  let claimed = false, policyCalls = 0, outputCalls = 0;
  const node = createHarnessNode(options(), environment(call));
  node.registerPolicy({ ref: policyRef, authorize(request, context) {
    policyCalls++; assert.deepEqual(request, prepared); assert.equal(context.principalID, "alice"); assert.deepEqual(context.config, { mode: "strict" }); return true;
  } });
  node.registerCapacity({ ...capacity(), validateOutput(value) { outputCalls++; assert.equal(value, "value"); if (scenario === "invalid-output") throw new Error("bad"); } }, { create() { throw new Error("no dependency needed"); } });
  await node.start();
  const observed = await reported.promise;
  assert("valid" in observed.conclusion);
  if (scenario === "tampered") assert.equal(observed.conclusion.issue?.code, "INVALID_ARGUMENT");
  else if (scenario === "invalid-output") assert.equal(observed.conclusion.issue?.code, "OUTPUT_VALIDATION_FAILED");
  else assert.equal(observed.conclusion.valid, true);
  assert.equal(policyCalls, scenario === "tampered" ? 0 : 1);
  assert.equal(outputCalls, scenario === "success" || scenario === "invalid-output" ? 1 : 0);
  await node.stop({ mode: "interrupt", timeoutMs: 100 });
});

for (const scenario of ["valid", "tampered", "revoked"] as const) test(`referenced report output validates only after authorized complete content: ${scenario}`, async () => {
  const report = { payload: { kind: "succeeded", value: "界".repeat(500) }, evidence: { receipt: "provider" }, measurements: [] };
  const bytes = Buffer.from(canonicalJson({ kind: "report", value: report }));
  const valueRef = { id: "value", owner: "owner", encoding: "utf8-v1", length: bytes.length, digest: createHash("sha256").update(bytes).digest("hex") };
  const prepared = { key: "one", kind: "capacity", target: ref, input: null, config: null, policies: [] };
  const reported = deferred<NodeRPCMap["report"]["params"]>();
  let claimed = false, outputCalls = 0, reads = 0;
  const call = (async (method, params) => {
    if (method === "register") return { ...params, expiresAt: 20_000, serverTime: 1_000, heartbeatMs: 10_000, pollMs: 1 };
    if (method === "claim") {
      if (claimed) return { assignment: null };
      claimed = true;
      return { assignment: { ...(params as NodeRPCMap["claim"]["params"]), jobID: "job", roundID: "round", assignmentID: "assignment", assignmentEpoch: 1,
        deadlineAt: 5_000, roundDeadlineAt: 10_000, payload: { kind: "capacity", ref, phase: "report-output", value: null, config: null,
          principalID: "alice", operation: "client.submit", context: { domainID: "domain", rootID: "root", runID: "run", frameID: "frame", actionID: "action",
            attemptID: "attempt", reportID: "report", reportPhase: "execute", reportEncoding: "report-ref-v1", originalReportRef: valueRef, prepared, policies: [] } } } };
    }
    if (method === "readValidationValue") {
      const request = params as NodeRPCMap["readValidationValue"]["params"];
      reads++;
      if (scenario === "revoked" && reads === 2) throw harnessError("FORBIDDEN", "revoked");
      const chunk = Buffer.from(bytes.subarray(request.offset, Math.min(bytes.length, request.offset + request.maxBytes)));
      if (scenario === "tampered" && reads === 1) chunk[chunk.indexOf(Buffer.from("report"))] = 0x73;
      return { offset: request.offset, data: chunk.toString("base64"), done: request.offset + chunk.length === bytes.length };
    }
    if (method === "verifyValidation") return { valid: true };
    if (method === "report") { reported.resolve(params as NodeRPCMap["report"]["params"]); return { conclusion: (params as NodeRPCMap["report"]["params"]).conclusion }; }
    if (method === "unregister") return { stopped: true };
    throw new Error("unexpected call");
  }) as NodeCall;
  const node = createHarnessNode(options(), environment(call));
  node.registerCapacity({ ...capacity(), validateOutput(value) { outputCalls++; assert.equal(value, report.payload.value); } }, { create() { throw new Error("must not execute"); } });
  await node.start();
  const observation = await reported.promise;
  assert("valid" in observation.conclusion);
  assert.equal(observation.conclusion.valid, scenario === "valid");
  assert.equal(outputCalls, scenario === "valid" ? 1 : 0);
  assert(reads >= 2);
  await node.stop({ mode: "interrupt", timeoutMs: 100 });
});
