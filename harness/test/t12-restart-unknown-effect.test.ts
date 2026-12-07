import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityContext, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T12 coordinator restart scans cancelled unknown effects without automatic reconcile or execute", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20000, assignmentTTLms: 5000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel", "client.getAction"); f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t12-restart-effects-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")); const server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let release!: () => void, context: CapacityContext | undefined, executes = 0, reconciles = 0, postRestartClaims = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const definition: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, current) {
    executes++; context = current;
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: current.actionID, value: input }) });
    await gate; return { payload: { kind: "succeeded", value: input }, evidence: { provider: "independent" }, measurements: [] };
  }, async reconcile() { reconciles++; return { payload: { kind: "unresolved", reason: { code: "NOT_ALLOWED", message: "unexpected automatic reconcile", details: null } }, evidence: null, measurements: [] }; } };
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "claim") postRestartClaims++;
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const a = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const b = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = a.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const target = b.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  target.registerCapacity(definition, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } }; } });
  try {
    await target.start(); await origin.start();
    const submitted = await client.client.submit({ requestKey: "cancel-unknown-effect-restart", agent: agentRef, input: null, config: null });
    await eventually(() => context && provider.records().requests.length === 1, "provider effect completed but execution report held");
    const actionID = context!.actionID, attemptID = context!.attemptID;
    await client.client.requestCancel({ requestKey: "cancel-before-restart", runID: submitted.runID, reason: "stop" });
    await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]; return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled"; }, "Action cancelled with external effect unknown to Harness");
    const before = f.observer.query("SELECT * FROM business_attempts WHERE action_id=?", [actionID]);
    assert.equal(before.length, 1); assert.equal(provider.records().effects.length, 1);
    await target.stop({ mode: "interrupt", timeoutMs: 10 }); await origin.stop({ mode: "interrupt", timeoutMs: 200 });
    f.clock.advance(6000);
    // Coordinator closes and reopens in the same process; no forced process termination is simulated.
    await f.restart();
    const replacement = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
    const newNode = replacement.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
    newNode.registerCapacity(definition, { create() { return {}; } }); await newNode.start();
    await eventually(() => postRestartClaims >= 3, "replacement node polls recovery scan");
    const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]!;
    const action = JSON.parse(row.snapshot_json as string);
    assert.equal(action.outcome.kind, "cancelled"); assert.equal(action.blocked?.code, "RECONCILIATION_REQUIRED"); assert.equal(action.latestAttempt.id, attemptID);
    assert.equal(f.observer.query("SELECT * FROM business_attempts WHERE action_id=?", [actionID]).length, 1);
    assert.equal(executes, 1); assert.equal(reconciles, 0); assert.equal(provider.records().requests.length, 1);
  } finally { release(); }
});

