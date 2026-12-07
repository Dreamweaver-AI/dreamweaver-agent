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
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 a small rewrite request receives a bounded exact report acknowledgement", { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-short-report-"));
  const databasePath = join(directory, "db.sqlite"), providerLog = join(directory, "provider.log");
  const credentials = nodeCredentials(); credentials[0]!.grant.definitions.push({ kind: "capacity", id: "test.original" });
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500, maxValueBytes: 10000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  let rewriteBytes = 0, echoVersion: string | null = null, receiptBytes = 0;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const value = incoming.url === "/v1/node" ? JSON.parse(body.toString()) : null;
    const headers: Record<string, string> = {};
    for (const [name, header] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof header === "string") headers[name] = header;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body: Uint8Array.from(body) });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (value?.method === "report" && value.params.assignment.payload?.phase === "rewrite") {
      rewriteBytes = body.length; echoVersion = response.headers.get("harness-node-echo-version"); receiptBytes = bytes.length;
    }
    const output: Record<string, string> = {};
    for (const [name, header] of response.headers) if (name === "content-type" || name.startsWith("harness-")) output[name] = header;
    outgoing.writeHead(response.status, output); outgoing.end(bytes);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const policyRef = { id: "test.policy", version: "1" }, originalRef = { id: "test.original", version: "1" }, key = "k".repeat(4000);
  let executeCalls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }] });
  node.registerPolicy({ ref: policyRef, rewrite(request) { return { ...request, target: capacityRef }; }, authorize() { return true; } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executeCalls++; appendFileSync(providerLog, `${context.actionID} ${context.attemptID}\n`, "utf8");
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key, kind: "capacity", target: originalRef, input: null, config: null }], wait: { all: [key] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "short-rewrite-echo", agent: agentRef, input: null, config: null });
  const action = await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [receipt.runID])[0];
    const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false;
  }, "rewritten Action completed", 15000);
  assert.equal(echoVersion, "2"); assert(rewriteBytes > 2500 && rewriteBytes < 1_048_576); assert(receiptBytes <= 2500);
  assert.deepEqual(action.original.target, originalRef); assert.deepEqual(action.request.target, capacityRef);
  assert.equal(executeCalls, 1); assert.equal(readFileSync(providerLog, "utf8"), `${action.id} ${action.latestAttempt.id}\n`);
  t.diagnostic(JSON.stringify({ runID: receipt.runID, actionID: action.id, attemptID: action.latestAttempt.id, rewriteBytes, receiptBytes, echoVersion, executeCalls }));
});
