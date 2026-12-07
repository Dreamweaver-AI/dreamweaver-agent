import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T13 child authorization survives a successful lease renewal while verification is in flight", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 20000, assignmentTTLms: 600 });
  const childRef = { id: "test.child", version: "1" }, policyRef = { id: "test.policy", version: "1" };
  const credentials = nodeCredentials();
  for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: childRef.id });
  f.auth.replace(credentials);
  let waiting = false, renewed = false, release!: () => void, childCalls = 0, verificationResponses = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const failures: { code: string; message: string }[] = [];
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
    const text = await response.text(), envelope = JSON.parse(text);
    if (request.method === "verifyLease") {
      verificationResponses++; assert.equal(envelope.ok, true);
      if (!waiting) { waiting = true; await gate; }
    }
    outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    if (request.method === "renewLease" && waiting && envelope.ok && !renewed) {
      renewed = true;
      // Let the renewal response install its local deadline before releasing
      // the older, equally valid verification response.
      setTimeout(release, 20);
    }
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const workerA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const workerB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const origin = workerA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }] });
  const target = workerB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 }, onError(error) { failures.push(error); } });
  const policy = { ref: policyRef, authorize() { return true; } };
  origin.registerPolicy(policy); target.registerPolicy(policy);
  target.registerAgent({ ref: childRef, validateInput() {}, validateOutput() {}, advance() {
    childCalls++;
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    return input.wake.kind === "start"
      ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "child", kind: "agent", target: childRef, input: null, config: null }], wait: { all: ["child"] } }
      : { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  try {
    await target.start(); await origin.start();
    const receipt = await client.client.submit({ requestKey: "t13-policy-renewal", agent: agentRef, input: null, config: null });
    await eventually(() => renewed && (childCalls > 0 || failures.length > 0), "concurrent renewal and verification finish");
    assert.equal(childCalls, 1, JSON.stringify(failures));
    assert.equal(failures.some(error => error.code === "EXECUTION_FENCED"), false);
    assert(verificationResponses >= 1);
    await eventually(() => {
      const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
      return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "succeeded";
    }, "authorized child result reaches its parent");
  } finally { release(); }
});
