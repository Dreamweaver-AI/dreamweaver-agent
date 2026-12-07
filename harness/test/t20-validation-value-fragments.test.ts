import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { startRPCServer, StaticAuthentication } from "../src/message/index.js";
import { connect, type NodeEnvironment } from "../src/message/client.js";
import type { HarnessNode, ValidationAssignment } from "../src/contract/index.js";

const ref = { id: "capacity", version: "1" };
const assignment = { jobID: "job", roundID: "round", payload: { kind: "capacity", ref, phase: "report-output", value: null,
  config: null, principalID: "alice", operation: "client.submit", context: { originalReportRef: { id: "report" } } },
  assignmentID: "assignment", assignmentEpoch: 1, nodeID: "node-a", incarnation: "incarnation", deadlineAt: 2000, roundDeadlineAt: 3000 } satisfies ValidationAssignment;

test("validation-value response fragments preserve long request identity and reauthorize each part", async t => {
  const grant = { principalID: "worker", roles: ["worker" as const], operations: [], nodeIDs: ["node-a"], nodeOperations: ["renew" as const],
    definitions: [{ kind: "capacity" as const, id: ref.id, versions: [ref.version] }] };
  const authentication = new StaticAuthentication([{ token: "token", grant }]);
  let checks = 0;
  const service = await startRPCServer({ authentication, assertAuthority() {}, handle() { throw new Error("unused"); },
    domainInfo: { domainID: "domain", protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
      defaultLimits: { maxDepth: 16, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
      maxPayloadBytes: 4096, maxValueBytes: 1024, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 },
    handleNode(request) { assert.equal(request.method, "readValidationValue"); return { offset: 0, data: Buffer.from("value").toString("base64"), done: true }; },
    authorizeNodeFragment(request, result, principal) {
      checks++; assert.equal(request.method, "readValidationValue"); assert.equal(principal.principalID, "worker");
      assert.deepEqual(result, { offset: 0, data: Buffer.from("value").toString("base64"), done: true });
    },
  });
  t.after(() => service.close());
  const requestID = "r".repeat(1500), binding = { domainID: "domain", principalID: "worker" };
  const initial = await fetch(`${service.endpoint}/v1/node`, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json",
    "harness-node-response-fragments": "2", "harness-fragment-limit": "1024" },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID, binding, method: "readValidationValue", params: { nodeID: "node-a", incarnation: "incarnation", assignment, offset: 0, maxBytes: 5 } }) });
  assert.equal(initial.status, 200); assert.equal(initial.headers.get("harness-fragment-version"), "2");
  const id = initial.headers.get("harness-fragment-id")!, total = Number(initial.headers.get("harness-fragment-total"));
  const first = Buffer.from(await initial.arrayBuffer()); assert(first.length <= 1024 && first.length < total);
  const initialChecks = checks;
  assert(initialChecks > 0, "the initial fragment must be authorized");
  const continuation = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json" }, body: JSON.stringify({ id, offset: first.length }) });
  assert.equal(continuation.status, 200);
  const second = Buffer.from(await continuation.arrayBuffer()); assert(second.length <= 1024);
  const parsed = JSON.parse(Buffer.concat([first, second]).toString("utf8"));
  assert.equal(parsed.requestID, requestID); assert.deepEqual(parsed.result, { offset: 0, data: "dmFsdWU=", done: true });
  assert(checks > initialChecks, "the continuation must be reauthorized");
  authentication.replace([{ token: "token", grant: { ...grant, nodeOperations: [] } }]);
  const denied = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json" }, body: JSON.stringify({ id, offset: 0 }) });
  assert.equal(denied.status, 403);
});

test("validation-value responses use the actual envelope budget and retain their byte offset", async t => {
  const grant = { principalID: "worker", roles: ["worker" as const], operations: [], nodeIDs: ["node-a"], nodeOperations: ["renew" as const],
    definitions: [{ kind: "capacity" as const, id: ref.id, versions: [ref.version] }] };
  const raw = Buffer.alloc(3000, 0x61);
  const service = await startRPCServer({ authentication: new StaticAuthentication([{ token: "token", grant }]), assertAuthority() {}, handle() { throw new Error("unused"); },
    domainInfo: { domainID: "domain", protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
      defaultLimits: { maxDepth: 16, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
      maxPayloadBytes: 4096, maxValueBytes: 1024, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 },
    handleNode(request) {
      if (request.method !== "readValidationValue") throw new Error("unexpected");
      return { offset: request.params.offset, data: raw.subarray(request.params.offset).toString("base64"), done: true };
    },
  });
  t.after(() => service.close());
  const pieces: Buffer[] = []; let offset = 0;
  while (offset < raw.length) {
    const response = await fetch(`${service.endpoint}/v1/node`, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({ protocolVersion: "harness/1", requestID: "r".repeat(300), binding: { domainID: "domain", principalID: "worker" }, method: "readValidationValue",
        params: { nodeID: "node-a", incarnation: "incarnation", assignment, offset, maxBytes: raw.length } }) });
    assert.equal(response.status, 200);
    const envelope = Buffer.from(await response.arrayBuffer()); assert(envelope.length <= 1024);
    const parsed = JSON.parse(envelope.toString("utf8")); assert.equal(parsed.result.offset, offset);
    const part = Buffer.from(parsed.result.data, "base64"); assert(part.length > 0);
    offset += part.length; assert.equal(parsed.result.done, offset === raw.length); pieces.push(part);
  }
  assert.deepEqual(Buffer.concat(pieces), raw);
});

test("SDK node transport assembles validation-value fragments after reauthorization", async t => {
  const workerID = "worker".repeat(250);
  const grant = { principalID: workerID, roles: ["worker" as const], operations: [], nodeIDs: ["node-a"], nodeOperations: ["renew" as const],
    definitions: [{ kind: "capacity" as const, id: ref.id, versions: [ref.version] }] };
  let checks = 0;
  const service = await startRPCServer({ authentication: new StaticAuthentication([{ token: "token", grant }]), assertAuthority() {}, handle(request) {
    if (request.method !== "session.getInfo") throw new Error("unexpected");
    return { domainID: "domain", principalID: "worker", protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
      defaultLimits: { maxDepth: 16, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
      maxPayloadBytes: 4096, maxValueBytes: 1024, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 };
  }, domainInfo: { domainID: "domain", protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
      defaultLimits: { maxDepth: 16, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
      maxPayloadBytes: 4096, maxValueBytes: 1024, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 },
    handleNode() { return { offset: 0, data: Buffer.from("value").toString("base64"), done: true }; },
    authorizeNodeFragment() { checks++; },
  });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string" && name !== "host" && name !== "content-length") headers[name] = value;
    if (incoming.url === "/v1/node" && JSON.parse(body.toString()).method === "readValidationValue") headers["harness-fragment-limit"] = "64";
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(Buffer.from(await response.arrayBuffer()));
  })().catch(error => outgoing.destroy(error)); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(async () => { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); await service.close(); });
  const address = proxy.address(); assert(address && typeof address !== "string");
  let environment!: NodeEnvironment;
  const session = await connect({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "token" }, (_options, env) => {
    environment = env; return { stop: async () => ({ stopped: true, remainingRunIDs: [], remainingActionIDs: [] }) } as unknown as HarnessNode;
  });
  session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  try {
    const result = await environment.call("readValidationValue", { nodeID: "node-a", incarnation: "incarnation", assignment, offset: 0, maxBytes: 5 });
    assert.deepEqual(result, { offset: 0, data: "dmFsdWU=", done: true });
    assert(checks >= 3, "the initial response, continuation and final authorization must be checked");
  } finally { await session.close(); }
});
