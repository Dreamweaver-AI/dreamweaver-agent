import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const method of ["admin.recheckAction", "admin.resolveAction"] as const) test(`T15 lost ${method} response recovers original command receipt`, { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.recheckAction", "admin.resolveAction", "client.getAction", "client.getCommand"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: capacityRef.id }, { kind: "agent", id: agentRef.id }] } });
  f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-lost-provider-"));
  const provider = new ExternalEffectStore(join(directory, "effect.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let dropped = false, release!: () => void, reconciles = 0;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization! }, body });
    const responseBody = await response.text();
    if (!dropped && request.method === method) { dropped = true; outgoing.destroy(); return; }
    outgoing.writeHead(response.status, { "content-type": "application/json" }); outgoing.end(responseBody);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "admin-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: "effect" }) });
    throw new Error("provider response lost");
  }, async reconcile() { reconciles++; await barrier; return { payload: { kind: "unresolved", reason: { code: "UNKNOWN", message: "pending", details: null } }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  try {
    await node.start(); const run = await client.client.submit({ requestKey: `submit-${method}`, agent: agentRef, input: null, config: null });
    const row = await eventually(() => { const r = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [run.runID])[0]; const a = r && JSON.parse(r.snapshot_json as string); return a?.blocked ? a : false; }, "blocked action after independent provider effect");
    const action = await admin.client.getAction({ actionID: row.id });
    const recheck = { requestKey: "lost-recheck", actionID: action.id, expectedRevision: action.revision, reason: "verify original effect" };
    const resolve = { requestKey: "lost-resolve", actionID: action.id, expectedRevision: action.revision, resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: "verified" }, measurements: [] }, evidence: { receipt: provider.records().effects[0]!.id } };
    const call = () => method === "admin.recheckAction" ? admin.admin.recheckAction(recheck) : admin.admin.resolveAction(resolve);
    await assert.rejects(call(), (error: any) => error.info?.disposition === "uncertain");
    assert.equal(dropped, true);
    const command = await admin.client.getCommand({ requestKey: method === "admin.recheckAction" ? recheck.requestKey : resolve.requestKey });
    assert.equal(command?.status, "applied");
    const replay = await call(); assert.deepEqual(replay, command!.result);
    assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    if (method === "admin.recheckAction") {
      await eventually(() => reconciles === 1, "one explicit recheck");
      assert.equal(f.observer.query("SELECT COUNT(*) n FROM action_attempt_state WHERE action_id=? AND mode='recheck-only'", [action.id])[0]!.n, 1);
    } else assert.equal(f.observer.query("SELECT COUNT(*) n FROM action_observations WHERE action_id=? AND source='operator'", [action.id])[0]!.n, 1);
    t.diagnostic(`lost response: ${JSON.stringify({ method, runID: run.runID, actionID: action.id, requestKey: command!.requestKey, receiptID: provider.records().effects[0]!.id, providerRequests: provider.records().requests.length })}`);
  } finally { release(); }
});
