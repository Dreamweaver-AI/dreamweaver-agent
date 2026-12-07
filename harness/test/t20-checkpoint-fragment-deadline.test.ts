import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { checkpointDigest } from "../src/message/checkpoint-echo.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, nodeCredentials } from "./fixtures/node.js";

for (const scenario of ["normal", "tampered", "lost"] as const) test(`T20 legal checkpoint confirmation remains bound to its original receipt: ${scenario}`, { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-checkpoint-deadline-"));
  const databasePath = join(directory, "db.sqlite"), effectLog = join(directory, "effect.log");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    limits: { maxResponseBytes: 1024, maxValueBytes: 262_144 }, node: { sessionTTLms: 120_000, assignmentTTLms: 60_000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  let sawRead!: () => void, sawSaved!: () => void;
  const readStarted = new Promise<void>(resolve => { sawRead = resolve; }), saved = new Promise<void>(resolve => { sawSaved = resolve; });
  let finish!: () => void; const finishGate = new Promise<void>(resolve => { finish = resolve; });
  const delayed = new Set<string>();
  let fragments = 0, request: any, lookup: any, tampered = false;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), value = JSON.parse(body.toString());
    if (value.method === "checkpointAction") request ??= value;
    if (value.method === "readCheckpoint") { lookup = value; sawRead(); }
    const headers: Record<string, string> = { authorization: incoming.headers.authorization!, "content-type": "application/json" };
    for (const [name, header] of Object.entries(incoming.headers)) if (name.startsWith("harness-") && typeof header === "string") headers[name] = header;
    const upstream = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body: Uint8Array.from(body) });
    let data = Buffer.from(await upstream.arrayBuffer());
    if (value.method === "checkpointAction" && !tampered && upstream.headers.get("harness-node-checkpoint-echo-version") === "2" && scenario !== "normal") {
      tampered = true;
      if (scenario === "lost") { outgoing.destroy(); return; }
      const acknowledgement = JSON.parse(data.toString()); acknowledgement.result.digest = "0".repeat(64);
      data = Buffer.from(JSON.stringify(acknowledgement));
    }
    if ((value.method === "checkpointAction" || value.method === "readCheckpoint") && upstream.headers.has("harness-fragment-id")) delayed.add(upstream.headers.get("harness-fragment-id")!);
    if (incoming.url === "/v2/response-fragment" && delayed.has(value.id) && value.release !== true) {
      fragments++; await new Promise<void>(resolve => setTimeout(resolve, 50));
    }
    const responseHeaders: Record<string, string> = {};
    for (const [name, header] of upstream.headers) if (name === "content-type" || name.startsWith("harness-")) responseHeaders[name] = header;
    outgoing.writeHead(upstream.status, responseHeaders); outgoing.end(data);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { finish(); await worker.close({ timeoutMs: 100 }); await client.close(); observer.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const checkpoint = "v".repeat(128_000);
  let executeCalls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    executeCalls++; appendFileSync(effectLog, `${context.actionID} ${context.attemptID}\n`, "utf8");
    const savedCheckpoint = await context.saveCheckpoint(checkpoint); assert.equal(savedCheckpoint.value, checkpoint); sawSaved(); await finishGate;
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "checkpoint-1024-deadline", agent: agentRef, input: null, config: null });
  const first = await Promise.race([saved.then(() => "saved"), readStarted.then(() => "readCheckpoint")]);
  assert(request);
  const records = observer.query("SELECT id FROM history WHERE type='checkpoint.committed' AND subject_id=?", [request.params.actionID]);
  assert.equal(records.length, 1);
  assert.equal(executeCalls, 1);
  assert.equal(readFileSync(effectLog, "utf8"), `${request.params.actionID} ${request.params.attemptID}\n`);
  t.diagnostic(JSON.stringify({ requestKey: "checkpoint-1024-deadline", runID: receipt.runID, actionID: request.params.actionID,
    attemptID: request.params.attemptID, operationID: request.params.operationID, maxResponseBytes: 1024,
    checkpointBytes: Buffer.byteLength(JSON.stringify(checkpoint)), fragmentLatencyMs: 50, fragmentsBeforeOutcome: fragments, first, executeCalls }));
  if (scenario === "normal") {
    assert.equal(first, "saved", "an already committed legal checkpoint should confirm without restarting its transfer");
    const requestID = randomUUID(), operationID = randomUUID(), altered = { ...request.params, operationID, value: "conflict" };
    const hint = checkpointDigest(requestID, request.binding, operationID, { revision: 1, value: "conflict" });
    const conflict = await fetch(`${service.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer worker-token",
      "harness-node-response-fragments": "2", "harness-fragment-limit": "1024", "harness-node-checkpoint-digest": hint },
      body: JSON.stringify({ ...request, requestID, params: altered }) });
    assert.equal(conflict.headers.get("harness-node-checkpoint-echo-version"), null);
    assert.equal((await conflict.json() as { error: { code: string } }).error.code, "REVISION_CONFLICT");
    assert.equal(observer.query("SELECT id FROM history WHERE type='checkpoint.committed' AND subject_id=?", [request.params.actionID]).length, 1);
  }
  else {
    assert.equal(first, "readCheckpoint", "tampered or lost confirmation must resolve through the original receipt");
    assert(tampered); assert(lookup);
    assert.equal(lookup.params.operationID, request.params.operationID);
    assert.equal(lookup.params.attemptID, request.params.attemptID);
    await saved;
    assert.equal(observer.query("SELECT id FROM history WHERE type='checkpoint.committed' AND subject_id=?", [request.params.actionID]).length, 1);
    assert.equal(executeCalls, 1);
  }
});
