import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { NodeFragmentSender, type NodeFragmentMeta } from "../src/message/node-fragments.js";
import { NODE_PROTOCOL_CAPABILITY, NODE_PROTOCOL_HEADER } from "../src/message/node-protocol-version.js";
import { canonicalJson } from "../src/contract/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";
import { readStoredReport } from "./fixtures/report.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }
for (const scenario of ["observation-first", "forged-expiry"] as const) test(`T20 v3 report finalization protects ${scenario} and rejects forged source`, { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-v3-finalize-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(); const other = structuredClone(credentials[1]!); other.token = "other-worker-token"; other.grant.principalID = "other-worker"; credentials.push(other);
  const auth = new StaticAuthentication(credentials), service = await startCoordinator({ databasePath, authentication: auth,
    limits: { maxPayloadBytes: 10000, maxValueBytes: 1_300_000, maxFrameBytes: 2_000_000, maxResponseBytes: 10000 },
    node: { sessionTTLms: 120_000, assignmentTTLms: 60_000, heartbeatMs: 1000, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true }), provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const blocked = deferred<{ meta: NodeFragmentMeta; bytes: Buffer }>(), release = deferred<void>(); let first: { meta: NodeFragmentMeta; bytes: Buffer } | undefined, held = false;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
    if (incoming.url === "/v2/node-request-fragment" && incoming.headers["harness-node-report-finalize-version"] === "3") {
      const meta = { transferID: String(incoming.headers["harness-transfer-id"]), offset: Number(incoming.headers["harness-fragment-offset"]), total: Number(incoming.headers["harness-fragment-total"]), digest: String(incoming.headers["harness-fragment-sha256"]) };
      if (meta.offset === 0 && !first) first = { meta, bytes: body };
      if (!held && meta.offset + body.length === meta.total) { held = true; blocked.resolve({ meta, bytes: body }); await release.promise; }
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof value === "string") headers[name] = value;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body }); const bytes = Buffer.from(await response.arrayBuffer());
    const output: Record<string, string> = {}; for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) output[name] = value;
    outgoing.writeHead(response.status, output); outgoing.end(bytes);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { release.resolve(); auth.replace(credentials); await worker.close({ timeoutMs: 1000 }); await client.close(); observer.close(); provider.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  let calls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; provider.apply(context.actionID, "once"); return { payload: { kind: "failed", error: { code: "EXPECTED", message: "x".repeat(1_100_000), details: null } }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "v3-report-finalize", agent: agentRef, input: null, config: null });
  const last = await blocked.promise; assert(first); const original = JSON.parse(Buffer.concat([first.bytes, last.bytes]).toString());
  assert.equal(original.method, "reportAction"); const params = original.params, expiry = params.grant.expiresAt;
  const count = () => Number(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [params.actionID])[0]!.n);
  const post = async (fragment: { meta: NodeFragmentMeta; bytes: Buffer }, expiresAt: number, observationOnly: boolean, token = "worker-token") => {
    const response = await fetch(`${service.endpoint}/v2/node-request-fragment`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream",
      "harness-fragment-version": "2", "harness-node-canonical-request": "1", [NODE_PROTOCOL_HEADER]: NODE_PROTOCOL_CAPABILITY,
      "harness-node-report-finalize-version": "3", "harness-node-report-expires-at": String(expiresAt), "harness-node-report-observation-only": observationOnly ? "1" : "0",
      "harness-transfer-id": fragment.meta.transferID, "harness-fragment-offset": String(fragment.meta.offset), "harness-fragment-total": String(fragment.meta.total), "harness-fragment-sha256": fragment.meta.digest }, body: Uint8Array.from(fragment.bytes) });
    return { status: response.status, value: await response.json() as any };
  };
  const revoked = structuredClone(credentials); revoked[1]!.grant.nodeOperations = revoked[1]!.grant.nodeOperations!.filter(method => method !== "report"); auth.replace(revoked);
  const forbidden = await post(last, expiry, false); assert.equal(forbidden.status, 403); assert.equal(forbidden.value.error.code, "FORBIDDEN"); assert.equal(count(), 0); auth.replace(credentials);
  const otherPrincipal = await post(last, expiry, false, "other-worker-token"); assert.equal(otherPrincipal.value.error.code, "INVALID_ARGUMENT"); assert.equal(count(), 0);
  for (const mutation of ["binding", "epoch"] as const) {
    const forged = structuredClone(original); if (mutation === "binding") forged.binding.principalID = "other-worker"; else forged.params.grant.epoch++;
    const sender = new NodeFragmentSender(Buffer.from(canonicalJson(forged)), 1_048_576, `v3-forged-${mutation}`);
    assert.equal((await post(sender.fragment(0), expiry, false)).value.nextOffset, 1_048_576);
    const denied = await post(sender.fragment(1_048_576), expiry, false);
    assert.equal(denied.value.ok, false); assert.equal(denied.value.error.code, mutation === "binding" ? "SESSION_MISMATCH" : "FORBIDDEN"); assert.equal(count(), 0);
  }
  // A forged future expiry cannot turn the old source into authority. The
  // other scenario commits an explicitly late report with an older expiry.
  const observation = await post(last, scenario === "forged-expiry" ? Number.MAX_SAFE_INTEGER : expiry - 1, scenario === "observation-first");
  assert.equal(observation.value.ok, true); assert.equal(observation.value.requestID, original.requestID); assert.equal(count(), 1);
  const row = observer.query("SELECT * FROM action_reports WHERE action_id=?", [params.actionID])[0]!;
  assert.equal(row.authority_json, null); assert.equal(row.attempt_id, params.attemptID); assert.deepEqual(readStoredReport(observer, row), params.report);
  const renewed = await post(last, expiry, false); assert.equal(renewed.value.ok, true); assert.equal(renewed.value.requestID, original.requestID); assert.equal(count(), 1);
  assert.equal(observer.query("SELECT authority_json FROM action_reports WHERE action_id=?", [params.actionID])[0]!.authority_json, null);
  release.resolve(); await eventually(() => observer.query("SELECT id FROM action_observations WHERE action_id=?", [params.actionID])[0] ?? false, "original late observation", 10000);
  assert.equal(calls, 1); assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1);
  t.diagnostic(JSON.stringify({ scenario, runID: run.runID, actionID: params.actionID, attemptID: params.attemptID, transferID: last.meta.transferID,
    forbidden: forbidden.value.error.code, forgedBinding: "SESSION_MISMATCH", forgedEpoch: "FORBIDDEN", forgedExpiry: Number.MAX_SAFE_INTEGER,
    originalRequestID: original.requestID, laterAuthority: null, reportCount: count(), providerEffects: provider.records().effects.length }));
});
