import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { connectHarness, HarnessError } from "../src/index.js";
import { agentRef, eventually, nodesFixture, seedRound } from "./fixtures/node.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) };
}
async function proxy(t: TestContext, upstream: string, intercept: (method: string, forward: () => Promise<{ status: number; body: string; capability: string | null }>) => Promise<{ status: number; body: string; capability: string | null } | null>) {
  const server = createServer(async (incoming, outgoing) => {
    try {
      let body = "";
      for await (const chunk of incoming) body += chunk;
      const request = JSON.parse(body) as { method: string };
      const result = await intercept(request.method, async () => {
        const response = await fetch(`${upstream}${incoming.url}`, { method: "POST", headers: {
          "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? ""),
        }, body });
        return { status: response.status, body: await response.text(), capability: response.headers.get("harness-node-capability") };
      });
      if (result === null) { outgoing.destroy(); return; }
      outgoing.writeHead(result.status, { "content-type": "application/json", ...(result.capability ? { "harness-node-capability": result.capability } : {}) });
      outgoing.end(result.body);
    } catch { outgoing.destroy(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return `http://127.0.0.1:${address.port}`;
}

test("closing during a delayed registration fences its later arrival and leaves no online session", async t => {
  const f = await nodesFixture(t);
  const arrived = deferred<void>(), release = deferred<void>(), late = deferred<{ body: string }>();
  const endpoint = await proxy(t, f.endpoint, async (method, forward) => {
    if (method !== "register") return forward();
    arrived.resolve();
    await release.promise;
    const result = await forward();
    late.resolve(result);
    return result;
  });
  t.after(() => release.resolve());
  const session = f.track(await connectHarness({ endpoint, tokenProvider: () => "worker-token" }));
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() { assert.fail("closed node must not validate"); }, validateOutput() {}, advance() { assert.fail("pure channel"); } });
  const starting = assert.rejects(node.start(), error => error instanceof HarnessError);
  await arrived.promise;
  assert.deepEqual(await session.close({ timeoutMs: 500 }), { stopped: true, remainingRunIDs: [], remainingActionIDs: [] });
  await starting;
  assert.equal(f.observer.query("SELECT incarnation FROM node_sessions WHERE state=?", ["online"]).length, 0);
  release.resolve();
  const result = JSON.parse((await late.promise).body);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "NODE_STATE_INVALID");
  assert.equal(f.observer.query("SELECT incarnation FROM node_sessions WHERE state=?", ["online"]).length, 0);
});

test("closing after a committed registration loses its response still unregisters the original incarnation", async t => {
  const f = await nodesFixture(t);
  const committed = deferred<void>();
  const endpoint = await proxy(t, f.endpoint, async (method, forward) => {
    const response = await forward();
    if (method === "register") { committed.resolve(); return null; }
    return response;
  });
  const session = f.track(await connectHarness({ endpoint, tokenProvider: () => "worker-token" }));
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { assert.fail("pure channel"); } });
  const starting = assert.rejects(node.start(), error => error instanceof HarnessError);
  await committed.promise;
  assert.equal((await session.close({ timeoutMs: 500 })).stopped, true);
  await starting;
  assert.equal(f.observer.query("SELECT incarnation FROM node_sessions WHERE state=?", ["online"]).length, 0);
  assert.equal(f.observer.query("SELECT kind FROM definition_catalog WHERE kind=?", ["agent"]).length, 1);
});

test("Session close bounds an interrupted asynchronous contract violation and retains its first report", async t => {
  const f = await nodesFixture(t);
  const entered = deferred<void>(), exit = deferred<void>();
  const session = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() { entered.resolve(); return exit.promise; }, validateOutput() {}, advance() { assert.fail("pure channel"); } });
  const round = seedRound(f.databasePath, f.observer, f.clock.now());
  await node.start();
  await entered.promise;
  await eventually(() => f.observer.query("SELECT state FROM validation_jobs WHERE id=?", [round.jobID])[0]?.state === "accepted" || false, "invalid asynchronous validator report");
  await assert.rejects(node.stop({ mode: "drain", timeoutMs: 100 }), error => error instanceof HarnessError && error.info.code === "NODE_STATE_INVALID");
  const stopping = node.stop({ mode: "interrupt", timeoutMs: 100 });
  const before = performance.now();
  const report = await session.close({ timeoutMs: 5 });
  assert.equal(report.stopped, false);
  assert(performance.now() - before < 500);
  exit.resolve();
  assert.equal((await stopping).stopped, true);
  assert.deepEqual(await session.close(), report);
});
