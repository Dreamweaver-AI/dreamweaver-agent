import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { nodeDataLimit } from "../src/message/limits.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";
import { readStoredReport } from "./fixtures/report.js";

test("T20 an existing worker Session uses the new Attempt value limit after an increase", { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-raised-node-value-"));
  const databasePath = join(directory, "db.sqlite"), providerLog = join(directory, "provider.log");
  const auth = new StaticAuthentication(nodeCredentials());
  const nodeOptions = { sessionTTLms: 10000, assignmentTTLms: 5000, heartbeatMs: 200, pollMs: 5 };
  let service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 4096, maxValueBytes: 128, maxResponseBytes: 1024 }, node: nodeOptions });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  let reportBytes = 0, assignmentLimit = 0, assignmentResponseBytes = 0;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction") reportBytes = body.length;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    const text = await response.text(), value = JSON.parse(text);
    if (request.method === "claim" && value.ok && value.result.assignment?.action) {
      assignmentLimit = value.result.assignment.reportValueLimit; assignmentResponseBytes = Buffer.byteLength(text);
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    for (const name of ["harness-max-response-bytes", "harness-node-max-request-bytes", "harness-node-max-response-bytes", "harness-node-capability"]) {
      const value = response.headers.get(name); if (value !== null) headers[name] = value;
    }
    outgoing.writeHead(response.status, headers);
    outgoing.end(text);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  let client: Awaited<ReturnType<typeof connectHarness>> | undefined;
  t.after(async () => { await worker.close(); await client?.close(); observer.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const original = await worker.getInfo();
  const oldNodeLimit = nodeDataLimit(original.maxPayloadBytes, original.maxValueBytes, original.maxResponseBytes);
  const nextV = oldNodeLimit + 4096;
  const report = { payload: { kind: "succeeded" as const, value: "v".repeat(oldNodeLimit + 1024) }, evidence: { id: "provider" }, measurements: [{ name: "once", value: 1, unit: null }] };
  assert(Buffer.byteLength(JSON.stringify(report)) < nextV);
  let calls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; appendFileSync(providerLog, `${context.actionID} ${context.attemptID}\n`, "utf8"); return report;
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "i".repeat(1500), config: null }], wait: { all: ["one"] } };
  } });
  await node.start();
  await service.close();
  service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 4096, maxValueBytes: nextV,
    maxResponseBytes: nextV * 5 }, node: nodeOptions });
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const receipt = await client.client.submit({ requestKey: "raised-v-old-session", agent: agentRef, input: null, config: null });
  const row = await eventually(() => observer.query("SELECT p.* FROM action_reports p JOIN actions a ON a.id=p.action_id WHERE a.run_id=?", [receipt.runID])[0] ?? false,
    "original report transported by the existing worker Session");
  assert.equal(assignmentLimit, nextV);
  assert(assignmentResponseBytes > original.maxResponseBytes);
  assert(reportBytes > oldNodeLimit);
  assert.deepEqual(readStoredReport(observer, row), { kind: "report", value: report });
  assert.equal(readFileSync(providerLog, "utf8"), `${row.action_id} ${row.attempt_id}\n`);
  assert.equal(calls, 1);
  t.diagnostic(JSON.stringify({ requestKey: "raised-v-old-session", runID: receipt.runID, actionID: row.action_id, attemptID: row.attempt_id,
    oldNodeLimit, oldResponseLimit: original.maxResponseBytes, assignmentResponseBytes, newAttemptValueLimit: nextV, reportRequestBytes: reportBytes, calls }));
});
