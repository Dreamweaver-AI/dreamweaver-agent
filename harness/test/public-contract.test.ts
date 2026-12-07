import assert from "node:assert/strict";
import test from "node:test";
import * as sdk from "../src/index.js";
import { HarnessError } from "../src/index.js";
import {
  canonicalJson, copyJson, harnessError, jsonEqual, parseJson,
  parseRPCRequest, toHarnessError, validateAdvanceInput, validateDecision,
  validateErrorInfo, validateReport, validateRPCRequest, validateRPCResponse,
} from "../src/contract/index.js";

function invalid(operation: () => unknown, code = "INVALID_ARGUMENT"): void {
  assert.throws(operation, (error: unknown) => error instanceof HarnessError && error.info.code === code && error.info.disposition === "rejected");
}
const request = () => ({
  protocolVersion: "harness/1", requestID: "transport-1",
  binding: { domainID: "domain-1", principalID: "alice" }, method: "client.submit",
  params: { requestKey: "command-1", agent: { id: "echo", version: "1" }, input: { extension: true }, config: null },
});
const completedRun = () => ({
  id: "run-1", rootID: "run-1", parentActionID: null, revision: 1,
  agent: { id: "echo", version: "1" }, input: null, config: null,
  lifecycle: "completed", continuation: { entry: "finish", state: null }, wait: null,
  outcome: { kind: "succeeded", value: null }, cancelRequested: false,
  cancellation: null, blocked: null,
  limits: { maxDepth: 1, maxActions: 1, maxFrames: 1, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
  rootActionCount: 0, frameCount: 1, createdAt: 1, updatedAt: 2, completedAt: 2,
});
const settledAction = () => ({
  id: "action-1", runID: "run-1", revision: 1,
  original: { key: "echo", kind: "capacity", target: { id: "echo", version: "1" }, input: null, config: null },
  request: { key: "echo", kind: "capacity", target: { id: "echo", version: "1" }, input: null, config: null, policies: [] },
  status: "settled", latestAttempt: null, executionCount: 0,
  checkpoint: { revision: 0, value: null }, outcome: { kind: "succeeded", value: null },
  outcomeObservationID: null, cancelRequested: false, cancellation: null,
  blocked: null, recheckRequested: false, remoteRunID: null, latestObservation: null,
  createdAt: 1, updatedAt: 2, settledAt: 2,
});

test("V02 rejects duplicate decoded keys at every depth, including escaped keys", () => {
  for (const source of ['{"x":1,"x":2}', '{"x":1,"\\u0078":2}', '[{"a":{"q":1,"q":2}}]', '{"__proto__":0,"__proto__":1}']) invalid(() => parseJson(source));
  assert.deepEqual(parseJson('{"__proto__":{"safe":true}}'), JSON.parse('{"__proto__":{"safe":true}}'));
  assert.equal(Object.getPrototypeOf(parseJson('{"__proto__":0}')), Object.prototype);
});

test("V02 rejects numeric overflow, unsafe binary64 integers, and nonzero underflow", () => {
  for (const source of ["1e309", "-1e309", "9007199254740992", "-9007199254740992", "1e-9999", "-0.0001e-9999", "NaN", "Infinity"]) invalid(() => parseJson(source));
  for (const value of [NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) invalid(() => copyJson(value));
  assert.equal(parseJson("5e-324"), Number.MIN_VALUE);
  assert.equal(parseJson("0e-99999"), 0);
  assert.equal(parseJson("-9007199254740991"), -Number.MAX_SAFE_INTEGER);
  assert.equal(parseJson("0.1"), 0.1);
});

test("V02 normalization follows independent expected encodings and preserves Unicode", () => {
  assert.equal(canonicalJson({ z: -0, a: [3, { b: true, a: "汉" }] }), '{"a":[3,{"a":"汉","b":true}],"z":0}');
  assert(jsonEqual({ a: 1, b: 2 }, { b: 2, a: 1 }));
  assert(!jsonEqual([1, 2], [2, 1]));
  assert(!jsonEqual("é", "e\u0301"));
  assert.equal(Object.is(parseJson("-0"), -0), false);
});

test("JSON syntax validation does not accept partial or nonstandard tokens", () => {
  for (const source of ["", "01", "1.", "+1", "[1,]", '{"a":1,}', '{"a" 1}', "null false", '"a\n"', '"\\x00"', "\u00a0null", "[", "{"]) invalid(() => parseJson(source));
  assert.deepEqual(parseJson(' \n {"escaped":"a\\\"b\\\\c", "empty":[]} \r\t'), { escaped: 'a"b\\c', empty: [] });
});

test("memory JSON rejects behavior and lossy values without invoking getters or Proxy traps", () => {
  let calls = 0;
  const getter = Object.defineProperty({}, "secret", { enumerable: true, get() { calls++; throw new Error("secret"); } });
  const proxy = new Proxy({}, { getPrototypeOf() { calls++; throw new Error("secret"); } });
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  for (const value of [undefined, 1n, () => 1, new Date(), new Map(), getter, proxy, cycle, [, 1], Object.assign([1], { extra: true }), { x: undefined }, { [Symbol("key")]: 1 }, Object.defineProperty({}, "hidden", { value: 1 })]) invalid(() => copyJson(value));
  assert.equal(calls, 0);
  const shared = { x: 1 };
  assert.deepEqual(copyJson([shared, shared]), [{ x: 1 }, { x: 1 }]);
});

test("SDK copies values and omits undefined only at declared optional fields", () => {
  const input = { ...request(), params: { ...request().params, agent: { id: "echo", version: undefined }, limits: undefined } };
  const result = validateRPCRequest(input);
  assert.deepEqual(result.params, { requestKey: "command-1", agent: { id: "echo" }, input: { extension: true }, config: null });
  input.params.input.extension = false;
  assert.deepEqual((result.params as { input: unknown }).input, { extension: true });
  invalid(() => validateRPCRequest({ ...request(), params: { ...request().params, input: { optional: undefined } } }));
});

test("V02 public schemas reject unknown fields, including nested structures", () => {
  for (const value of [
    { ...request(), principalID: "forged" },
    { ...request(), params: { ...request().params, unknown: true } },
    { ...request(), params: { ...request().params, agent: { id: "echo", version: "1", digest: "x" } } },
    { ...request(), binding: { ...request().binding, role: "admin" } },
    { ...request(), params: { ...request().params, limits: { maxFrames: 1, extra: 1 } } },
  ]) invalid(() => validateRPCRequest(value));
  assert.equal(parseRPCRequest(JSON.stringify(request())).method, "client.submit");
});

test("public RPC only permits Client/Admin methods and correct handshake bindings", () => {
  for (const method of ["worker.claim", "node.register", "__proto__", "constructor"]) invalid(() => validateRPCRequest({ ...request(), method }));
  invalid(() => validateRPCRequest({ ...request(), binding: null }));
  assert.equal(validateRPCRequest({ protocolVersion: "harness/1", requestID: "hello", binding: null, method: "session.getInfo", params: {} }).binding, null);
  invalid(() => validateRPCRequest({ ...request(), protocolVersion: "harness/2" }), "PROTOCOL_MISMATCH");
});

test("all fourteen public RPC parameter shapes are callable and strict", () => {
  const cases: [string, unknown][] = [
    ["session.getInfo", {}], ["client.submit", request().params],
    ["client.getRun", { runID: "run" }], ["client.getRunByRequestKey", { requestKey: "submit" }],
    ["client.getAction", { actionID: "action" }], ["client.listActions", { runID: "run", limit: 1 }],
    ["client.requestCancel", { requestKey: "cancel", runID: "run", reason: null }],
    ["client.getCommand", { requestKey: "submit" }], ["client.getVersion", { kind: "agent", id: "echo" }],
    ["client.getHistory", { subject: { kind: "version", definitionKind: "capacity", id: "echo" } }],
    ["admin.resumeRun", { requestKey: "resume", runID: "run", expectedRevision: 0, evidence: { reason: "restored" } }],
    ["admin.recheckAction", { requestKey: "recheck", actionID: "action", expectedRevision: 0, reason: "request receipt arrived" }],
    ["admin.resolveAction", { requestKey: "resolve", actionID: "action", expectedRevision: 0, resolution: { kind: "settle", result: { kind: "failed", error: { code: "BUSINESS_FAILURE", message: "explicit failure", details: null } }, measurements: [] }, evidence: { receipt: "provider-receipt" } }],
    ["admin.adoptVersion", { requestKey: "adopt", kind: "capacity", ref: { id: "echo", version: "1" }, expectedRevision: 0, evidence: { evaluation: "test-result" } }],
  ];
  for (const [method, params] of cases) {
    assert.equal(validateRPCRequest({ ...request(), method, params }).method, method);
    invalid(() => validateRPCRequest({ ...request(), method, params: { ...params as object, unknown: true } }));
  }
});

test("public identifiers, revision, counts and timeout types follow the contract", () => {
  for (const requestKey of ["", " padded", "padded "]) invalid(() => validateRPCRequest({ ...request(), params: { ...request().params, requestKey } }));
  for (const maxFrames of [0, -1, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1]) invalid(() => validateRPCRequest({ ...request(), params: { ...request().params, limits: { maxFrames } } }));
  assert.doesNotThrow(() => validateRPCRequest({ ...request(), params: { ...request().params, limits: { maxFrames: 1, defaultWaitTimeoutMs: 0 } } }));
});

test("T01 frame and Decision schemas keep frameCount budget types separate from Core handles", () => {
  const limits = { maxDepth: 1, maxActions: 1, maxFrames: 1, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null };
  const frame = { frameID: "frame-1", run: { id: "run-1", rootID: "run-1", parentActionID: null, agent: { id: "echo", version: "1" }, input: null, config: null, limits }, continuation: { entry: "start", state: null }, wake: { kind: "start" } };
  assert.deepEqual(validateAdvanceInput(frame), frame);
  invalid(() => validateAdvanceInput({ ...frame, executionToken: "forged" }));
  invalid(() => validateAdvanceInput({ ...frame, run: { ...frame.run, frameCount: 1 } }));
  assert.deepEqual(validateDecision({ kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }), { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" });
  invalid(() => validateDecision({ kind: "complete", outcome: { kind: "succeeded", value: null } }));
  assert.deepEqual(validateDecision({ kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "echo", kind: "capacity", target: { id: "echo", version: undefined }, input: null, config: null }], wait: { all: ["echo"], timeoutMs: undefined } }), { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "echo", kind: "capacity", target: { id: "echo" }, input: null, config: null }], wait: { all: ["echo"] } });
});

test("Report validates execute versus reconciliation outcomes and independent metrics", () => {
  const report = { payload: { kind: "succeeded", value: { actual: "value" } }, evidence: null, measurements: [{ name: "calls", value: 1, unit: "call" }] };
  assert.deepEqual(validateReport(report, "execute"), report);
  invalid(() => validateReport({ ...report, payload: { kind: "cancelled", reason: null } }, "execute"));
  invalid(() => validateReport({ ...report, measurements: [{ name: "calls", value: Infinity, unit: null }] }, "execute"));
  assert.deepEqual(validateReport({ payload: { kind: "retryable" }, evidence: { receipt: "independent" }, measurements: [] }, "reconcile").payload, { kind: "retryable" });
  invalid(() => validateReport({ payload: { kind: "retryable" }, evidence: null, measurements: [] }, "reconcile"));
  for (const evidence of [false, 0]) {
    for (const payload of [{ kind: "retryable" }, { kind: "settled", result: report.payload }]) {
      invalid(() => validateReport({ payload, evidence, measurements: [] }, "reconcile"));
    }
  }
});

test("management evidence is nonempty; command error receipts cannot claim uncertainty", () => {
  const management = { ...request(), method: "admin.resumeRun", params: { requestKey: "resume", runID: "run", expectedRevision: 0, evidence: { reason: "dependency restored" } } };
  assert.doesNotThrow(() => validateRPCRequest(management));
  for (const evidence of [null, false, 0, "", "  ", [], {}]) invalid(() => validateRPCRequest({ ...management, params: { ...management.params, evidence } }));
  const response = { protocolVersion: "harness/1", requestID: "t-1", binding: request().binding, ok: true, result: { requestKey: "c-1", operation: "submit", status: "rejected", result: null, error: { code: "INTERNAL_ERROR", message: "unknown", disposition: "uncertain", details: null, retryAfterMs: null }, createdAt: 1, updatedAt: 1 } };
  invalid(() => validateRPCResponse(response, "client.getCommand"));
});

test("recheck reasons preserve free text but reject whitespace-only content", () => {
  const recheck = { ...request(), method: "admin.recheckAction", params: {
    requestKey: "recheck", actionID: "action-1", expectedRevision: 0, reason: "  provider receipt arrived\n",
  } };
  assert.deepEqual(validateRPCRequest(recheck).params, recheck.params);
  for (const reason of ["", " ", "\n\t"]) {
    invalid(() => validateRPCRequest({ ...recheck, params: { ...recheck.params, reason } }));
  }
});

test("V40 error metadata keeps deterministic rejection separate from commit uncertainty", () => {
  const info = { code: "VERSION_UNAVAILABLE", message: "Preparation expired", disposition: "rejected", details: { phase: "submit", roundID: "round-1", deadlineAt: 42 }, retryAfterMs: 100 } as const;
  assert.deepEqual(validateErrorInfo(info), info);
  assert.deepEqual(new HarnessError(info).info, info);
  assert.equal(toHarnessError(new Error("credential-test-value"), true).info.disposition, "uncertain");
  assert.equal(toHarnessError(new Error("failure"), false).info.disposition, "rejected");
  assert.equal(JSON.stringify(toHarnessError(new Error("credential-test-value"), true).info).includes("credential-test-value"), false);
  assert.equal(toHarnessError(harnessError("REQUEST_CONFLICT", "Conflict"), false).info.code, "REQUEST_CONFLICT");
  assert.equal(toHarnessError(harnessError("INTERNAL_ERROR", "After commit"), true).info.disposition, "uncertain");
  const transportError = harnessError("TRANSPORT_UNCERTAIN", "Lost response");
  assert.equal(transportError.info.disposition, "uncertain");
  assert.deepEqual(validateErrorInfo(transportError.info), transportError.info);
  const details = { deadlineAt: 42 };
  const isolated = harnessError("VERSION_UNAVAILABLE", "expired", details);
  details.deadlineAt = 9000;
  assert.deepEqual(isolated.info.details, { deadlineAt: 42 });
  invalid(() => validateErrorInfo({ ...info, retryAfterMs: -1 }));
  invalid(() => validateErrorInfo({ ...info, code: "TRANSPORT_UNCERTAIN" }));
});

test("response validation checks unknown fields and refuses malformed error envelopes", () => {
  const response = { protocolVersion: "harness/1", requestID: "t-1", binding: request().binding, ok: true, result: { runID: "r-1", acceptedAt: 1, agent: { id: "echo", version: "1" } } };
  assert.deepEqual(validateRPCResponse(response, "client.submit"), response);
  invalid(() => validateRPCResponse({ ...response, result: { ...response.result, lease: "internal" } }, "client.submit"));
  invalid(() => validateRPCResponse({ ...response, ok: false, error: null }, "client.submit"));
});

test("Run responses require consistent lifecycle, outcome and completion time", () => {
  const response = { protocolVersion: "harness/1", requestID: "run-query", binding: request().binding, ok: true, result: completedRun() };
  assert.deepEqual(validateRPCResponse(response, "client.getRun"), response);
  for (const patch of [
    { outcome: null }, { completedAt: null }, { outcome: null, completedAt: null },
    { lifecycle: "started" }, { lifecycle: "started", outcome: null },
    { lifecycle: null, completedAt: null },
  ]) {
    invalid(() => validateRPCResponse({ ...response, result: { ...response.result, ...patch } }, "client.getRun"));
  }
  for (const lifecycle of [null, "started", "suspended", "resumed"]) {
    const result = { ...response.result, lifecycle, outcome: null, completedAt: null };
    const validated = validateRPCResponse({ ...response, result }, "client.getRun");
    assert(validated.ok);
    assert.deepEqual(validated.result, result);
  }
});

test("applied command receipts contain the original operation return shape", () => {
  const results = {
    submit: { runID: "run-1", acceptedAt: 1, agent: { id: "echo", version: "1" } },
    cancel: completedRun(),
    resumeRun: { ...completedRun(), lifecycle: "suspended", outcome: null, completedAt: null },
    recheckAction: { ...settledAction(), status: "running", outcome: null, settledAt: null, recheckRequested: true, blocked: { code: "RECONCILIATION_REQUIRED", message: "Provider result unknown", details: null } },
    resolveAction: settledAction(),
    adoptVersion: { kind: "capacity", id: "echo", ref: { id: "echo", version: "1" }, revision: 1, evidence: { evaluation: "passed" }, updatedAt: 2 },
  };
  for (const [operation, result] of Object.entries(results)) {
    const command = { requestKey: `command-${operation}`, operation, status: "applied", result, error: null, createdAt: 1, updatedAt: 2 };
    const response = { protocolVersion: "harness/1", requestID: "command-query", binding: request().binding, ok: true, result: command };
    const validated = validateRPCResponse(response, "client.getCommand");
    assert(validated.ok);
    assert.deepEqual(validated.result, command);
    for (const result of [null, {}, "not an operation receipt"]) {
      invalid(() => validateRPCResponse({ ...response, result: { ...command, result } }, "client.getCommand"));
    }
  }
  const mismatched = { requestKey: "command-submit", operation: "submit", status: "applied", result: completedRun(), error: null, createdAt: 1, updatedAt: 2 };
  invalid(() => validateRPCResponse({ protocolVersion: "harness/1", requestID: "command-query", binding: request().binding, ok: true, result: mismatched }, "client.getCommand"));
});

test("runtime SDK exports only the contracted connection and error class", () => {
  assert.deepEqual(Object.keys(sdk).sort(), ["HarnessError", "connectHarness"]);
});
