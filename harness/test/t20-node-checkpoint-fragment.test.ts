import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const scenario of ["authorization", "expired", "session-expired", "lost-response"] as const) test(`T20 checkpoint fragments preserve the original receipt: ${scenario}`, async t => {
  const expired = scenario === "expired" || scenario === "session-expired";
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 30_000 });
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let saved: any, sdkLookups = 0;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    const headers: Record<string, string> = { authorization: incoming.headers.authorization!, "content-type": "application/json" };
    for (const [name, value] of Object.entries(incoming.headers)) if (name.startsWith("harness-") && typeof value === "string") headers[name] = value;
    if (request.method === "readCheckpoint") sdkLookups++;
    if (request.method === "checkpointAction" || request.method === "readCheckpoint") { headers["harness-node-response-fragments"] = "2"; headers["harness-fragment-limit"] = "1024"; }
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers, body });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (request.method === "checkpointAction" && !saved) { saved = request; await gate; if (scenario === "lost-response") { outgoing.destroy(); return; } }
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) responseHeaders[name] = value;
    outgoing.writeHead(response.status, responseHeaders); outgoing.end(bytes);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { release(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let complete = false;
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    const checkpoint = await context.saveCheckpoint("v".repeat(8_000)); assert.equal(checkpoint.value, "v".repeat(8_000)); complete = true;
    return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start(); await client.client.submit({ requestKey: "t20-checkpoint-fragments", agent: agentRef, input: null, config: null });
  await eventually(() => saved || false, "checkpoint committed with response held");
  const fragment = async (method: string, params: any) => {
    const requestID = randomUUID();
    const first = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { authorization: "Bearer worker-token", "content-type": "application/json", "harness-node-response-fragments": "2", "harness-fragment-limit": "1024" }, body: JSON.stringify({ ...saved, requestID, method, params }) });
    assert.equal(first.headers.get("harness-fragment-version"), "2", await first.clone().text());
    return { first, requestID, id: first.headers.get("harness-fragment-id")! };
  };
  const continuation = (id: string, offset: number) => fetch(`${f.endpoint}/v2/response-fragment`, { method: "POST", headers: { authorization: "Bearer worker-token", "content-type": "application/json" }, body: JSON.stringify({ id, offset }) });
  const save = await fragment("checkpointAction", saved.params);
  const first = Buffer.from(await save.first.arrayBuffer()), buffers = [first], total = Number(save.first.headers.get("harness-fragment-total"));
  while (buffers.reduce((n, b) => n + b.length, 0) < total) { const next = await continuation(save.id, buffers.reduce((n, b) => n + b.length, 0)); assert.equal(next.status, 200); buffers.push(Buffer.from(await next.arrayBuffer())); }
  const envelope = JSON.parse(Buffer.concat(buffers).toString()); assert.equal(envelope.requestID, save.requestID); assert.equal(envelope.result.checkpoint.value, "v".repeat(8_000));
  const { expectedRevision: _revision, value: _value, ...source } = saved.params;
  const read = await fragment("readCheckpoint", source); const readFirst = Buffer.from(await read.first.arrayBuffer());
  let resultCode: string;
  if (expired) {
    f.clock.advance(scenario === "session-expired" ? 120_001 : 30_001);
    if (scenario === "session-expired") {
      const originalRead = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { authorization: "Bearer worker-token", "content-type": "application/json" }, body: JSON.stringify({ ...saved, requestID: randomUUID(), method: "readCheckpoint", params: source }) });
      const originalBody = await originalRead.json() as any;
      assert.equal(originalBody.ok, true); assert.equal(originalBody.result.checkpoint.value, "v".repeat(8_000));
    }
    const chunks = [readFirst], readTotal = Number(read.first.headers.get("harness-fragment-total"));
    while (chunks.reduce((n, b) => n + b.length, 0) < readTotal) { const next = await continuation(read.id, chunks.reduce((n, b) => n + b.length, 0)); assert.equal(next.status, 200, await next.clone().text()); assert.match(next.headers.get("content-type") ?? "", /^application\/octet-stream/, await next.clone().text()); chunks.push(Buffer.from(await next.arrayBuffer())); }
    const receipt = JSON.parse(Buffer.concat(chunks).toString()); assert.equal(receipt.result.checkpoint.value, "v".repeat(8_000));
    const deniedWrite = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { authorization: "Bearer worker-token", "content-type": "application/json" }, body: JSON.stringify({ ...saved, requestID: randomUUID(), params: { ...saved.params, operationID: randomUUID(), expectedRevision: 1 } }) });
    const deniedBody = await deniedWrite.json() as any; assert.equal(deniedBody.ok, false); assert.equal(deniedBody.error.code, "EXECUTION_FENCED"); resultCode = deniedBody.error.code;
  } else {
    const credentials = nodeCredentials(); credentials[0]!.grant.definitions = []; f.auth.replace(credentials);
    const rejected = await continuation(read.id, readFirst.length); const rejectedBody = await rejected.json() as any;
    assert.equal(rejectedBody.ok, false); assert.equal(rejectedBody.error.code, "FORBIDDEN"); resultCode = rejectedBody.error.code;
  }
  assert.equal(f.observer.query("SELECT id FROM history WHERE type=? AND subject_id=?", ["checkpoint.committed", saved.params.actionID]).length, 1);
  f.auth.replace(nodeCredentials()); release(); if (!expired) await eventually(() => complete, "original checkpoint delivered");
  if (scenario === "lost-response") assert(sdkLookups > 0, "SDK recovers the original checkpoint through readCheckpoint");
  t.diagnostic(JSON.stringify({ scenario, actionID: saved.params.actionID, attemptID: saved.params.attemptID, operationID: saved.params.operationID, requestID: save.requestID, fragments: buffers.length, resultCode, sdkLookups, checkpointCommits: 1 }));
});
