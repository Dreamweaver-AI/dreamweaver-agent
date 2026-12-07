import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T17 Run history authorizes original and rewritten Action refs per page and fragment, including restart", { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t17-history-definitions-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory", "client.getAction");
  credentials[0]!.grant.definitions.push({ kind: "capacity", id: "test.original" });
  const auth = new StaticAuthentication(credentials), options = { databasePath, authentication: auth, limits: { maxResponseBytes: 100000, maxValueBytes: 10000 } };
  let service = await startCoordinator(options); const observer = new SQLiteStore(databasePath, { readOnly: true });
  let release!: () => void, reached!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); const blocked = new Promise<void>(resolve => { reached = resolve; });
  let hold = false, held = false;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
    if (hold && !held && incoming.url === "/v2/response-fragment") { held = true; reached(); await gate; }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof value === "string") headers[name] = value;
    if (incoming.url === "/v1/rpc" && JSON.parse(body.toString()).method === "client.getHistory") headers["harness-fragment-limit"] = "1024";
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body }); const bytes = Buffer.from(await response.arrayBuffer());
    const output: Record<string, string> = {}; for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) output[name] = value;
    outgoing.writeHead(response.status, output); outgoing.end(bytes);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  let client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const fragmented = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "alice-token" });
  t.after(async () => { release(); await worker.close(); await client.close(); await fragmented.close(); observer.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const policyRef = { id: "test.policy", version: "1" }, originalRef = { id: "test.original", version: "1" }, key = "k".repeat(4000), errors: unknown[] = [];
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: null }], onError(error) { errors.push(error); } });
  node.registerPolicy({ ref: policyRef, rewrite(request) { return { ...request, target: capacityRef }; }, authorize() { return true; } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key, kind: "capacity", target: originalRef, input: null, config: null }], wait: { all: [key] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "t17-history-definitions", agent: agentRef, input: null, config: null });
  const decision = await eventually(() => observer.query("SELECT id,sequence FROM history WHERE subject_id=? AND type='run.decision_committed'", [run.runID])[0] ?? false, "committed rewritten decision", 15_000)
    .catch(error => { throw new Error(`${error.message}; work=${JSON.stringify(observer.query("SELECT kind,stage FROM work_items"))}; jobs=${JSON.stringify(observer.query("SELECT state,json_extract(payload_json,'$.phase') phase,json_extract(payload_json,'$.ref') ref FROM validation_jobs"))}; errors=${JSON.stringify(errors)}`); });
  const action = observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [run.runID])[0]!; const view = JSON.parse(action.snapshot_json as string);
  assert.deepEqual(view.original.target, originalRef); assert.deepEqual(view.request.target, capacityRef);
  const subject = { kind: "run" as const, runID: run.runID }; let cursor: string | undefined, decisionCursor: string | undefined;
  for (;;) { const before = cursor; const page = await client.client.getHistory({ subject, limit: 1, ...(cursor ? { cursor } : {}) });
    if (page.items[0]?.id === decision.id) { decisionCursor = before; break; }
    assert(page.nextCursor); cursor = page.nextCursor; }
  assert(decisionCursor);
  const resolved = await eventually(() => observer.query("SELECT id FROM history WHERE subject_id=? AND type='wait.resolved'", [run.runID])[0] ?? false, "resolved wait", 15_000);
  const cursorBefore = async (id: unknown) => { let next: string | undefined; for (;;) { const before = next; const page = await client.client.getHistory({ subject, limit: 1, ...(next ? { cursor: next } : {}) }); if (page.items[0]?.id === id) return before; assert(page.nextCursor); next = page.nextCursor; } };
  const resolvedCursor = await cursorBefore(resolved.id); assert(resolvedCursor);
  const revoke = (target: string) => auth.replace(credentials.map(entry => entry.token === "alice-token" ? { ...entry, grant: { ...entry.grant, definitions: entry.grant.definitions.filter(def => def.id !== target) } } : entry));
  const forbidden = (error: unknown) => error instanceof HarnessError && error.info.code === "FORBIDDEN";
  revoke(capacityRef.id); assert.equal((await client.client.getHistory({ subject, limit: 1 })).items[0]?.type, "run.accepted");
  await assert.rejects(client.client.getHistory({ subject, limit: 1, cursor: decisionCursor }), forbidden);
  await assert.rejects(client.client.getHistory({ subject, limit: 1, cursor: resolvedCursor }), forbidden);
  auth.replace(credentials); revoke(originalRef.id); await assert.rejects(client.client.getHistory({ subject, limit: 1, cursor: decisionCursor }), forbidden);
  auth.replace(credentials);
  hold = true; const streamed = fragmented.client.getHistory({ subject, limit: 1, cursor: decisionCursor }); await blocked;
  revoke(capacityRef.id); release(); await assert.rejects(streamed, error => error instanceof HarnessError && error.info.code === "TRANSPORT_UNCERTAIN");
  auth.replace(credentials); await client.close(); await service.close(); service = await startCoordinator(options);
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  revoke(capacityRef.id); await assert.rejects(client.client.getHistory({ subject, limit: 1, cursor: decisionCursor }), forbidden);
  auth.replace(credentials); const recovered = await client.client.getHistory({ subject, limit: 1, cursor: decisionCursor }); assert.equal(recovered.items[0]?.id, decision.id);
  t.diagnostic(JSON.stringify({ runID: run.runID, eventID: decision.id, sequence: decision.sequence, actionID: action.id, originalRef, fixedRef: capacityRef,
    decisionCursor, fragmentBlocked: held, revokedOriginal: "FORBIDDEN", revokedFixed: "FORBIDDEN", fragmentRevocation: "TRANSPORT_UNCERTAIN", afterRestart: recovered.items[0]?.id }));
});
