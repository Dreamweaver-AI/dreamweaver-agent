import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const lost of [false, true]) test(`T20 large checkpoint upload confirms the original receipt${lost ? " after response loss" : ""}`, { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-large-checkpoint-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    limits: { maxPayloadBytes: 10000, maxValueBytes: 1_300_000, maxFrameBytes: 2_000_000, maxResponseBytes: 10000 },
    node: { sessionTTLms: 120_000, assignmentTTLms: 60_000, heartbeatMs: 1_000, pollMs: 5 } });
  const db = new DatabaseSync(databasePath, { readOnly: true });
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let captured: any, lookup: any, checkpointEcho: any, responseVersion: string | null = null, requestVersion: string | undefined, requestLimit: string | undefined;
  const pending = new Map<string, Buffer[]>();
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
    let original: any;
    if (incoming.url === "/v1/node") { const request = JSON.parse(body.toString()); if (request.method === "readCheckpoint") lookup = request; }
    if (incoming.url === "/v2/node-request-fragment") {
      const id = String(incoming.headers["harness-transfer-id"]), parts = pending.get(id) ?? []; parts.push(body); pending.set(id, parts);
      const end = Number(incoming.headers["harness-fragment-offset"]) + body.length;
      if (end === Number(incoming.headers["harness-fragment-total"])) original = JSON.parse(Buffer.concat(parts).toString());
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof value === "string") headers[name] = value;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (original?.method === "checkpointAction" && !captured) {
      captured = original; requestVersion = headers["harness-node-response-fragments"]; requestLimit = headers["harness-fragment-limit"];
      if (response.headers.get("harness-node-checkpoint-echo-version") === "2") checkpointEcho = JSON.parse(bytes.toString());
      responseVersion = response.headers.get("harness-fragment-version") ?? response.headers.get("harness-node-checkpoint-echo-version"); await gate; if (lost) { outgoing.destroy(); return; }
    }
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) responseHeaders[name] = value;
    outgoing.writeHead(response.status, responseHeaders); outgoing.end(bytes);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  assert.equal((await client.getInfo()).maxResponseBytes, 10000, "public response budget remains unchanged");
  t.after(async () => { release(); await worker.close(); await client.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); db.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let saved = false, executed = 0;
  const value = "v".repeat(1_100_000);
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executed++; const result = await context.saveCheckpoint(value); assert.equal(result.value, value); saved = true;
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "large-checkpoint", agent: agentRef, input: null, config: null });
  await eventually(() => captured || false, "large checkpoint response barrier", 15_000);
  const checkpointCount = () => Number(db.prepare("SELECT COUNT(*) n FROM history WHERE type='checkpoint.committed' AND subject_id=?").get(captured.params.actionID)!.n);
  assert.equal(checkpointCount(), 1); assert.equal(saved, false); assert.equal(executed, 1);
  assert.equal(requestVersion, "2"); assert.equal(requestLimit, "1048576"); assert.equal(responseVersion, "2");
  assert.equal(typeof captured.requestID, "string"); assert(captured.requestID.length > 0);
  if (checkpointEcho) { assert.equal(checkpointEcho.requestID, captured.requestID); assert.deepEqual(checkpointEcho.binding, captured.binding); }
  release(); await eventually(() => saved, "original checkpoint delivered", 15_000); assert.equal(checkpointCount(), 1); assert.equal(executed, 1);
  if (lost) { assert(lookup); assert.equal(lookup.params.operationID, captured.params.operationID); assert.equal(lookup.params.attemptID, captured.params.attemptID); }
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: captured.params.actionID, attemptID: captured.params.attemptID,
    operationID: captured.params.operationID, requestID: captured.requestID, valueBytes: Buffer.byteLength(value), requestVersion, requestLimit, responseVersion, lost, lookupOperationID: lookup?.params.operationID ?? null, checkpointCount: checkpointCount(), executed }));
});
