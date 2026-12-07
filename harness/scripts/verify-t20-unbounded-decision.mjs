// Isolated schema/size model. This does not claim the current transport accepts
// these decisions: it demonstrates that the public structural contract itself
// gives no finite bound from P, V, F and maxActions alone.
import assert from "node:assert/strict";
import { validateAdvanceInput, validateDecision, validateRPCResponse, canonicalJson, assertJsonValueSize } from "../../dist/harness/src/contract/index.js";
const P = 1024, V = 64, F = 1024;
const limits = { maxDepth: 1, maxActions: 1, maxFrames: 2, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null };
const frame = { frameID: "frame", run: { id: "run", rootID: "run", parentActionID: null, agent: { id: "agent", version: "1" }, input: null, config: null, limits }, continuation: { entry: "start", state: null }, wake: { kind: "start" } };
validateAdvanceInput(frame); assert(Buffer.byteLength(canonicalJson(frame)) < F); assertJsonValueSize(null, V);
const binding = { domainID: "domain", principalID: "alice" };
const submit = { protocolVersion: "harness/1", requestID: "req", binding, method: "client.submit", params: { requestKey: "submit", agent: { id: "agent", version: "1" }, input: null, config: null, limits } };
assert(Buffer.byteLength(canonicalJson(submit)) < P);
for (const field of ["key", "entry", "ref"]) for (const n of [1000, 10000, 100000, 1000000]) {
  const huge = "x".repeat(n), key = field === "key" ? huge : "one";
  const ref = { id: field === "ref" ? huge : "capacity", version: "1" };
  const original = { key, kind: "capacity", target: ref, input: null, config: null };
  const decision = { kind: "dispatch", continuation: { entry: field === "entry" ? huge : "next", state: null }, actions: [original], wait: { all: [key] } };
  validateDecision(decision); assert.equal(decision.actions.length, limits.maxActions);
  const action = { id: "action", runID: "run", revision: 0, original, request: { ...original, policies: [] }, status: "accepted", latestAttempt: null, executionCount: 0, checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null, cancelRequested: false, cancellation: null, blocked: null, recheckRequested: false, remoteRunID: null, latestObservation: null, createdAt: 1, updatedAt: 1, settledAt: null };
  const envelope = { protocolVersion: "harness/1", requestID: "read", binding, ok: true, result: action };
  validateRPCResponse(envelope, "client.getAction");
  const run = { id: "run", rootID: "run", parentActionID: null, revision: 1, agent: frame.run.agent, input: null, config: null, lifecycle: "suspended", continuation: decision.continuation, wait: { id: "wait", actionKeys: [key], deadlineAt: null, winner: null }, outcome: null, cancelRequested: false, cancellation: null, blocked: null, limits, rootActionCount: 1, frameCount: 1, createdAt: 1, updatedAt: 1, completedAt: null };
  const runEnvelope = { ...envelope, result: run }; validateRPCResponse(runEnvelope, "client.getRun");
  const decisionBytes = Buffer.byteLength(canonicalJson(decision)), actionResponseBytes = Buffer.byteLength(canonicalJson(envelope));
  const runResponseBytes = Buffer.byteLength(canonicalJson(runEnvelope));
  if (field !== "entry") assert(actionResponseBytes > 2 * n);
  if (field === "entry") assert(runResponseBytes > n);
  assert(decisionBytes > n);
  process.stdout.write(JSON.stringify({ field, n, P, V, F, maxActions: limits.maxActions, submitBytes: Buffer.byteLength(canonicalJson(submit)), frameBytes: Buffer.byteLength(canonicalJson(frame)), decisionBytes, actionResponseBytes, runResponseBytes }) + "\n");
}
