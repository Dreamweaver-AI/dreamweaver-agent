import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { harnessError, type DomainInfo, type NodeRPCRequest, type NodeSession } from "../src/contract/index.js";
import { startRPCServer, StaticAuthentication, type PrincipalGrant } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { NODE_PROTOCOL_CAPABILITY } from "../src/message/node-protocol-version.js";

const ref = { id: "test.echo", version: "1" };
const worker = (): PrincipalGrant => ({ principalID: "worker", roles: ["worker"], operations: [],
  definitions: [{ kind: "capacity", id: ref.id, versions: [ref.version] }], nodeIDs: ["node-a"],
  nodeOperations: ["register", "renew", "claim", "report", "unregister"] });
const registration = () => ({ nodeID: "node-a", incarnation: "incarnation-a", definitions: [{ kind: "capacity", ref }],
  concurrency: { runs: 1, actions: 1 }, policies: [] });
function domain(domainID: string): Omit<DomainInfo, "principalID"> {
  return { domainID, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
    defaultLimits: { maxDepth: 1, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
    maxPayloadBytes: 1_048_576, maxResponseBytes: 4_194_304, maxValueBytes: 262_144, maxFrameBytes: 1_048_576, maxPageSize: 100 };
}
async function setup(t: TestContext, handle?: (request: NodeRPCRequest) => unknown | Promise<unknown>) {
  const directory = mkdtempSync(join(tmpdir(), "harness-node-protocol-"));
  const path = join(directory, "harness.sqlite");
  const store = new SQLiteStore(path);
  const authentication = new StaticAuthentication([{ token: "worker-token", grant: worker() }]);
  let calls = 0;
  const server = await startRPCServer({ domainInfo: domain(store.domainID), authentication, assertAuthority: () => store.assertAuthority(),
    handle: () => { throw harnessError("STATE_CONFLICT", "No public task handler"); },
    handleNode: request => { calls++; return handle ? handle(request) : { nodeID: request.params.nodeID, incarnation: request.params.incarnation,
      expiresAt: 2_000, serverTime: 1_000, heartbeatMs: 100, pollMs: 20 } satisfies NodeSession; } });
  t.after(async () => {
    await server.close(); store.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    rmSync(directory, { recursive: true, force: true });
  });
  const binding = { domainID: store.domainID, principalID: "worker" };
  return { server, path, authentication, store, binding, calls: () => calls };
}
async function raw(endpoint: string, body: unknown, route = "/v1/node") {
  const response = await fetch(endpoint + route, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token", "harness-node-capability": NODE_PROTOCOL_CAPABILITY }, body: JSON.stringify(body) });
  return { status: response.status, envelope: await response.json() as any };
}
function request(binding: object, method = "register", params: unknown = registration()) {
  return { protocolVersion: "harness/1", requestID: "transport-request", binding, method, params };
}

test("internal node protocol uses a separate authenticated endpoint and current explicit worker grants", async t => {
  const { server, authentication, binding, calls } = await setup(t);
  assert.equal((await raw(server.endpoint, request(binding))).envelope.ok, true);
  assert.equal(calls(), 1);
  const denied: PrincipalGrant[] = [
    { ...worker(), roles: ["client"] }, { ...worker(), nodeIDs: ["node-b"] },
    { ...worker(), nodeOperations: ["claim"] }, { ...worker(), definitions: [] },
    { ...worker(), definitions: [{ kind: "capacity", id: ref.id, versions: ["2"] }] },
  ];
  for (const grant of denied) {
    authentication.replace([{ token: "worker-token", grant }]);
    const response = await raw(server.endpoint, request(binding));
    assert.equal(response.status, 403); assert.equal(response.envelope.error.code, "FORBIDDEN");
  }
  assert.equal(calls(), 1);
  authentication.replace([{ token: "worker-token", grant: worker() }]);
  assert.equal((await raw(server.endpoint, request({ ...binding, principalID: "other" }))).envelope.error.code, "SESSION_MISMATCH");
  assert.equal((await raw(server.endpoint, request(binding), "/v1/rpc")).envelope.error.code, "INVALID_ARGUMENT");
  assert.equal((await raw(server.endpoint, request(binding, "client.getRun", { runID: "run" }))).envelope.error.code, "INVALID_ARGUMENT");
  assert.equal(calls(), 1);
});

test("node registration cannot bypass policy definition authorization", async t => {
  const { server, authentication, binding } = await setup(t);
  const params = { ...registration(), definitions: [{ kind: "policy", ref: { id: "policy", version: "1" } }] };
  assert.equal((await raw(server.endpoint, request(binding, "register", params))).envelope.error.code, "FORBIDDEN");
  authentication.replace([{ token: "worker-token", grant: { ...worker(), definitions: [{ kind: "policy", id: "policy", versions: ["1"] }] } }]);
  assert.equal((await raw(server.endpoint, request(binding, "register", params))).envelope.ok, true);
});

test("node protocol strictly rejects invalid assignments, contradictory conclusions and unknown fields before dispatch", async t => {
  const { server, binding, calls } = await setup(t);
  const assignment = { jobID: "job", roundID: "round", payload: { kind: "capacity", ref, phase: "input", value: { complete: [1, 2] },
    config: null, principalID: "alice", operation: "client.submit", context: { requestKey: "request" } },
    assignmentID: "assignment", assignmentEpoch: 1, nodeID: "node-a", incarnation: "incarnation-a", deadlineAt: 2_000, roundDeadlineAt: 3_000 };
  const params = { nodeID: "node-a", incarnation: "incarnation-a", assignment, conclusion: { valid: true, issue: null } };
  const malformed = [
    request(binding, "report", { ...params, assignment: { ...assignment, deadlineAt: 3_001 } }),
    request(binding, "report", { ...params, conclusion: { valid: false, issue: null } }),
    request(binding, "report", { ...params, assignment: { ...assignment, unexpected: true } }),
    request(binding, "register", { ...registration(), code: "function arbitrary() {}" }),
    request(binding, "renew", { nodeID: "node-a", incarnation: "incarnation-a" }),
  ];
  for (const body of malformed) assert.equal((await raw(server.endpoint, body)).envelope.error.code, "INVALID_ARGUMENT");
  assert.equal(calls(), 0);
});

test("old coordinator endpoint cannot dispatch internal node requests after a real SQLite takeover", async t => {
  const { server, binding, path, calls } = await setup(t);
  const replacement = new SQLiteStore(path);
  try {
    const response = await raw(server.endpoint, request(binding));
    assert.equal(response.envelope.error.code, "EXECUTION_FENCED");
    assert.equal(response.envelope.error.disposition, "rejected");
    assert.equal(calls(), 0);
  } finally { replacement.close(); }
});

test("node mutation preserves a committed receipt and treats an invalid post-handler response as uncertain", async t => {
  const { server, binding, path } = await setup(t, () => {
    const next = new SQLiteStore(path); next.close();
    return { nodeID: "node-a", incarnation: "incarnation-a", expiresAt: 2_000, serverTime: 1_000, heartbeatMs: 100, pollMs: 20 };
  });
  assert.equal((await raw(server.endpoint, request(binding))).envelope.ok, true);
  // A separate fresh listener exercises response validation without a stale initial gate.
  const second = await setup(t, () => ({ unexpected: true }));
  const invalid = await raw(second.server.endpoint, request(second.binding));
  assert.equal(invalid.envelope.error.code, "INTERNAL_ERROR");
  assert.equal(invalid.envelope.error.disposition, "uncertain");
});

test("original business authorization is current, complete and independent of the worker credential", () => {
  const business: PrincipalGrant = { principalID: "alice", roles: ["client"], operations: ["client.submit"], definitions: [{ kind: "capacity", id: ref.id, versions: ["1"] }] };
  const authentication = new StaticAuthentication([{ token: "worker-token", grant: worker() }, { token: "alice-token", grant: business }]);
  authentication.authorizePrincipal("alice", "client.submit", "capacity", ref);
  assert.throws(() => authentication.authorizePrincipal("worker", "client.submit", "capacity", ref), /original business principal/);
  authentication.replace([{ token: "worker-token", grant: worker() }, { token: "alice-token", grant: { ...business, definitions: [] } }]);
  assert.throws(() => authentication.authorizePrincipal("alice", "client.submit", "capacity", ref), /original business principal/);
  authentication.replace([{ token: "worker-token", grant: worker() }]);
  assert.throws(() => authentication.authorizePrincipal("alice", "client.submit", "capacity", ref), /original business principal/);
});
