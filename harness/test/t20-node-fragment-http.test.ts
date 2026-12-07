import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { NODE_PROTOCOL_CAPABILITY, NODE_PROTOCOL_HEADER } from "../src/message/node-protocol-version.js";
import { canonicalJson } from "../src/contract/index.js";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { NodeFragmentSender, type NodeFragmentMeta } from "../src/message/node-fragments.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

test("T20 a fragmented Driver decision survives a dropped fragment without partial admission", { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-node-fragment-http-")), databasePath = join(directory, "coordinator.sqlite");
  const provider = new DatabaseSync(join(directory, "provider.sqlite")); provider.exec("CREATE TABLE effects(action_id TEXT, attempt_id TEXT) STRICT");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.listActions", "client.getAction", "client.getHistory");
  const otherWorker = structuredClone(credentials[1]!); otherWorker.token = "other-worker-token"; otherWorker.grant.principalID = "other-worker"; credentials.push(otherWorker);
  const auth = new StaticAuthentication(credentials);
  const service = await startCoordinator({ databasePath, authentication: auth, limits: { maxPayloadBytes: 10000, maxValueBytes: 1024, maxFrameBytes: 4_000_000, maxResponseBytes: 8_000_000 },
    node: { sessionTTLms: 120_000, assignmentTTLms: 30_000, heartbeatMs: 1_000, pollMs: 5 } });
  const db = new DatabaseSync(databasePath, { readOnly: true });
  const blocked = deferred<{ meta: NodeFragmentMeta; bytes: Buffer }>(), resumed = deferred<NodeFragmentMeta>(), restarted = deferred<NodeFragmentMeta>(), release = deferred<void>(); let held = false, reset = false;
  const transfers: { id: string; offset: number; total: number; digest: string }[] = [];
  let firstFragment: { meta: NodeFragmentMeta; bytes: Buffer } | undefined;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
      if (incoming.url === "/v2/node-request-fragment") {
        const info = { id: String(incoming.headers["harness-transfer-id"]), offset: Number(incoming.headers["harness-fragment-offset"]),
          total: Number(incoming.headers["harness-fragment-total"]), digest: String(incoming.headers["harness-fragment-sha256"]) };
        transfers.push(info);
        const meta = { transferID: info.id, offset: info.offset, total: info.total, digest: info.digest };
        if (info.total > 1_048_576 && info.offset === 0 && !firstFragment) firstFragment = { meta, bytes: body };
        else if (info.offset === 0 && reset && firstFragment && info.id === firstFragment.meta.transferID) restarted.resolve(meta);
        if (info.total > 1_048_576 && info.offset > 0 && firstFragment && meta.transferID === firstFragment.meta.transferID) {
          if (!held) { held = true; blocked.resolve({ meta, bytes: body }); }
          else if (!reset) {
            reset = true; resumed.resolve(meta);
            // Simulate a coordinator that lost its ephemeral transfer on restart.
            outgoing.writeHead(400, { "harness-fragment-reset": "2", "content-length": "0" }); outgoing.end(); return;
          }
          await release.promise; outgoing.destroy(); return;
        }
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof value === "string") headers[name] = value;
      const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
      const returned = Buffer.from(await response.arrayBuffer()), responseHeaders: Record<string, string> = {};
      for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) responseHeaders[name] = value;
      outgoing.writeHead(response.status, responseHeaders); outgoing.end(returned);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { release.resolve(); await worker.close(); await client.close(); db.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  const key = "k".repeat(600_000); let advances = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    advances++;
    return input.wake.kind === "start" ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key, kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: [key] } }
      : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" };
  } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_value, context) { provider.prepare("INSERT INTO effects VALUES(?,?)").run(context.actionID, context.attemptID); return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  await node.start(); const receipt = await client.client.submit({ requestKey: "t20-node-fragment", agent: agentRef, input: null, config: null });
  const last = await blocked.promise; assert(firstFragment); assert.equal(firstFragment.meta.transferID, last.meta.transferID);
  const frame = db.prepare("SELECT id,state FROM frames WHERE run_id=?").get(receipt.runID)!;
  const assignment = db.prepare("SELECT state,assignment_id FROM driver_jobs WHERE id=?").get(frame.id)!;
  assert.equal(frame.state, "open"); assert.equal(assignment.state, "assigned");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM actions WHERE run_id=?").get(receipt.runID)!.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM facts WHERE run_id=?").get(receipt.runID)!.n, 0);
  assert.equal(provider.prepare("SELECT COUNT(*) n FROM effects").get()!.n, 0);
  // Hold the final fragment beyond the fixed NodeCall deadline. The next call
  // must resume at the acknowledged offset with exactly the same transfer.
  const retry = await resumed.promise;
  assert.equal(retry.transferID, last.meta.transferID); assert.equal(retry.digest, last.meta.digest); assert.equal(retry.offset, last.meta.offset);
  const restart = await restarted.promise;
  assert.equal(restart.transferID, retry.transferID); assert.equal(restart.digest, retry.digest); assert.equal(restart.offset, 0);
  assert.equal(transfers.filter(item => item.id === retry.transferID && item.offset === 0).length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM actions WHERE run_id=?").get(receipt.runID)!.n, 0);
  const post = async (part: { meta: NodeFragmentMeta; bytes: Buffer }, token = "worker-token") => {
    const response = await fetch(`${service.endpoint}/v2/node-request-fragment`, { method: "POST", headers: { "content-type": "application/octet-stream", authorization: `Bearer ${token}`,
      "harness-fragment-version": "2", "harness-node-canonical-request": "1", [NODE_PROTOCOL_HEADER]: NODE_PROTOCOL_CAPABILITY,
      "harness-transfer-id": part.meta.transferID, "harness-fragment-offset": String(part.meta.offset),
      "harness-fragment-total": String(part.meta.total), "harness-fragment-sha256": part.meta.digest }, body: Uint8Array.from(part.bytes) });
    return { status: response.status, value: await response.json() as any };
  };
  const wrongDigest = await post({ ...firstFragment, meta: { ...firstFragment.meta, digest: "0".repeat(64) } });
  assert.equal(wrongDigest.value.ok, false); assert.equal(wrongDigest.value.error.code, "REQUEST_CONFLICT");
  const corruptFirst = { ...firstFragment, meta: { ...firstFragment.meta, transferID: "bad-digest", digest: "0".repeat(64) } };
  const corruptLast = { ...last, meta: { ...last.meta, transferID: "bad-digest", digest: "0".repeat(64) } };
  assert.equal((await post(corruptFirst)).value.nextOffset, 1_048_576);
  const corrupt = await post(corruptLast); assert.equal(corrupt.value.ok, false); assert.equal(corrupt.value.error.code, "INVALID_ARGUMENT");
  const wrongOrder = await post({ ...last, meta: { ...last.meta, transferID: "wrong-order" } });
  assert.equal(wrongOrder.value.ok, false); assert.equal(wrongOrder.value.error.code, "INVALID_ARGUMENT");
  const wrongPrincipal = await post(last, "other-worker-token");
  assert.equal(wrongPrincipal.value.ok, false); assert.equal(wrongPrincipal.value.error.code, "INVALID_ARGUMENT");
  const originalRPC = JSON.parse(Buffer.concat([firstFragment.bytes, last.bytes]).toString("utf8"));
  assert.equal(originalRPC.method, "report"); assert.equal(originalRPC.params.assignment.assignmentID, assignment.assignment_id);
  const forgedRPC = structuredClone(originalRPC); forgedRPC.binding.principalID = "another-principal";
  const forgedSender = new NodeFragmentSender(Buffer.from(canonicalJson(forgedRPC)), 1_048_576, "forged-binding");
  assert.equal((await post(forgedSender.fragment(0))).value.nextOffset, 1_048_576);
  const forged = await post(forgedSender.fragment(1_048_576));
  assert.equal(forged.value.ok, false); assert.equal(forged.value.error.code, "SESSION_MISMATCH");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM actions WHERE run_id=?").get(receipt.runID)!.n, 0);
  assert.equal(provider.prepare("SELECT COUNT(*) n FROM effects").get()!.n, 0);
  // Both requests contain the same complete original RPC and race at the final
  // boundary. The coordinator must not execute the Driver result twice.
  const finalResponses = await Promise.all([post(last), post(last)]);
  for (const response of finalResponses) { assert.equal(response.value.ok, true); assert.equal(response.value.requestID, originalRPC.requestID); }
  const firstTransfer = transfers.find(item => item.total > 1_048_576)!; assert(firstTransfer); release.resolve();
  const action = await eventually(() => { const row = db.prepare("SELECT id,snapshot_json FROM actions WHERE run_id=?").get(receipt.runID); return row ?? false; }, "complete decision admitted", 15_000);
  const view = await client.client.getAction({ actionID: action.id as string }); assert.equal(view.original.key, key); assert.equal(view.request.key, key);
  await eventually(() => Number(provider.prepare("SELECT COUNT(*) n FROM effects").get()!.n) === 1 || false, "independent effect", 15_000);
  const copies = transfers.filter(item => item.total === firstTransfer.total && item.digest === firstTransfer.digest);
  assert(copies.some(item => item.offset === 0)); assert(copies.filter(item => item.offset > 0).length >= 2);
  const completeFrame = db.prepare("SELECT state FROM frames WHERE id=?").get(frame.id)!; assert.equal(completeFrame.state, "committed");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM actions WHERE run_id=?").get(receipt.runID)!.n, 1);
  t.diagnostic(JSON.stringify({ requestKey: "t20-node-fragment", runID: receipt.runID, frameID: frame.id, assignmentID: assignment.assignment_id, actionID: action.id,
    keyBytes: Buffer.byteLength(key), transferID: firstTransfer.id, digest: firstTransfer.digest, originalRequestID: originalRPC.requestID, fragments: copies.length, advances,
    rejected: [wrongDigest.value.error.code, corrupt.value.error.code, wrongOrder.value.error.code, wrongPrincipal.value.error.code, forged.value.error.code], concurrentFinals: finalResponses.length,
    provider: provider.prepare("SELECT * FROM effects").all() }));
});
