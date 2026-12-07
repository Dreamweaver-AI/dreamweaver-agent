import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connect, type NodeEnvironment } from "../src/message/client.js";
import { HarnessError, type HarnessNode } from "../src/contract/index.js";
import { nodeDataLimit } from "../src/message/limits.js";

test("T20 private claim budgets require valid correlated responses and preserve legacy fallback", async t => {
  let requestBudget: string | undefined, responseBudget: string | undefined, wrongBinding = false, padding = 0, receivedReports = 0;
  const server = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const request = JSON.parse(Buffer.concat(chunks).toString());
    const binding = { domainID: "domain", principalID: wrongBinding && request.method === "claim" ? "other" : "worker" };
    const info = { ...binding, protocolVersion: "harness/1", defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
      maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 128, maxFrameBytes: 4096,
      maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" };
    const result = request.method === "session.getInfo" ? info : request.method === "claim" ? { assignment: null } : { stored: true };
    if (request.method === "reportAction") receivedReports++;
    outgoing.writeHead(200, { "content-type": "application/json", ...(request.method === "claim" && requestBudget !== undefined ? { "harness-node-max-request-bytes": requestBudget } : {}),
      ...(request.method === "claim" && responseBudget !== undefined ? { "harness-node-max-response-bytes": responseBudget } : {}) });
    outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: request.requestID, binding, ok: true, result }) + (request.method === "claim" ? " ".repeat(padding) : ""));
  })().catch(() => outgoing.destroy()); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert(address && typeof address !== "string");
  let environment!: NodeEnvironment;
  const session = await connect({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "token" }, (_options, value) => {
    environment = value;
    return { stop: async () => ({ stopped: true, remainingRunIDs: [], remainingActionIDs: [] }) } as unknown as HarnessNode;
  });
  session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  t.after(() => session.close());
  const claim = () => environment.call("claim", { nodeID: "node-a", incarnation: "incarnation", claimRequestID: "claim" });
  const uncertain = (error: unknown) => error instanceof HarnessError && error.info.code === "TRANSPORT_UNCERTAIN";
  assert.deepEqual(await claim(), { assignment: null }); // Legacy peer without either header.
  requestBudget = "200000"; responseBudget = undefined;
  await assert.rejects(claim(), uncertain);
  for (const invalid of ["0", "-1", "1e6", "9007199254740992", "200000, 200000"]) {
    requestBudget = invalid; responseBudget = "200000";
    await assert.rejects(claim(), uncertain);
  }
  requestBudget = "200000"; responseBudget = "200000"; wrongBinding = true;
  await assert.rejects(claim(), uncertain);
  wrongBinding = false;
  const oldLimit = nodeDataLimit(4096, 128, 1024);
  const grant = { kind: "action" as const, subjectID: "action", nodeID: "node-a", workerPrincipalID: "worker", incarnation: "incarnation",
    epoch: 1, expiresAt: 1000, attemptID: "attempt", attemptNumber: 1 };
  const params = { nodeID: "node-a", incarnation: "incarnation", grant, actionID: "action", attemptID: "attempt", assignmentID: "attempt",
    phase: "execute" as const, report: { kind: "report" as const, value: "x".repeat(oldLimit + 1) } };
  await assert.rejects(environment.call("reportAction", params), (error: unknown) => error instanceof HarnessError && error.info.code === "LIMIT_EXCEEDED");
  assert.equal(receivedReports, 0, "invalid responses cannot increase the sending budget");
  padding = 5000;
  await assert.rejects(claim(), uncertain);
  await assert.rejects(environment.call("reportAction", params), (error: unknown) => error instanceof HarnessError && error.info.code === "LIMIT_EXCEEDED");
  assert.equal(receivedReports, 0, "an oversized first response cannot increase the sending budget");
  padding = 0;
  assert.deepEqual(await claim(), { assignment: null });
  assert.deepEqual(await environment.call("reportAction", params), { stored: true });
  assert.equal(receivedReports, 1);
});
