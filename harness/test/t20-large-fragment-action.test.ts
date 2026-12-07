import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { once } from "node:events";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { createQueryAccess } from "../src/execution/queries.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";
import { batch, write } from "./fixtures/storage.js";

test("a megabyte Action is reassembled within the existing deadline and rejects revoked continuations", { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-large-action-fragment-")), databasePath = join(directory, "db.sqlite");
  const entries = nodeCredentials(); entries[0]!.grant.operations.push("client.getAction");
  entries.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["client.getAction"],
    managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: capacityRef.id }] } });
  const auth = new StaticAuthentication(entries), service = await startCoordinator({ databasePath, authentication: auth,
    limits: { maxResponseBytes: 10000, maxValueBytes: 1_200_000 }, node: { sessionTTLms: 15000, assignmentTTLms: 5000, heartbeatMs: 200, pollMs: 10 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
  let hotClient: Awaited<ReturnType<typeof connectHarness>> | undefined, externalWrites: DatabaseSync | undefined, proxy: ReturnType<typeof createServer> | undefined;
  t.after(async () => { await hotClient?.close(); externalWrites?.close(); if (proxy) { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy!.close(() => resolve())); }
    await worker.close({ timeoutMs: 2000 }); await client.close(); await admin.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const message = "m".repeat(1_100_000), report = { payload: { kind: "succeeded" as const, value: message },
    evidence: { receipt: "original" }, measurements: [{ name: "performed", value: 1, unit: null }] };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { return report; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  await node.start(); const run = await client.client.submit({ requestKey: "large-fragment-action", agent: agentRef, input: null, config: null });
  const action = await eventually(() => observer.query(`SELECT a.id FROM actions a JOIN action_observations o ON o.action_id=a.id WHERE a.run_id=? LIMIT 1`, [run.runID])[0] ?? false, "large observation", 12000);
  externalWrites = new DatabaseSync(databasePath); externalWrites.exec("PRAGMA busy_timeout=1000");
  let writes = 0;
  proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    if (incoming.url === "/v2/response-fragment") { externalWrites!.prepare("UPDATE runs SET epoch=epoch+0 WHERE id=?").run(run.runID); writes++; }
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined && name !== "host" && name !== "content-length") headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body: Buffer.concat(chunks) });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(Buffer.from(await response.arrayBuffer()));
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  hotClient = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "alice-token" });
  const started = performance.now();
  const view = await hotClient.client.getAction({ actionID: action.id as string }, { timeoutMs: 10000 });
  assert.deepEqual(view.latestObservation?.reported, report); assert.deepEqual(view.outcome, report.payload);
  assert(performance.now() - started < 10000, "Action reassembly exceeded the existing 10-second deadline");
  assert(writes >= 100, "the continuation must exercise repeated unrelated SQLite commits");
  const initial = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token", "harness-fragment-version": "2", "harness-fragment-limit": "10000" },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID: "large-revocation", binding: client.binding, method: "client.getAction", params: { actionID: action.id } }) });
  const id = initial.headers.get("harness-fragment-id"), first = Buffer.from(await initial.arrayBuffer()); assert(id);
  const revoked = structuredClone(entries); revoked[0]!.grant.definitions = revoked[0]!.grant.definitions.filter(item => item.kind !== "capacity"); auth.replace(revoked);
  const resume = () => fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" }, body: JSON.stringify({ id, offset: first.length }) });
  assert.equal((await resume()).status, 403); auth.replace(entries); assert.equal((await resume()).status, 403);
  const adminInitial = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-token", "harness-fragment-version": "2", "harness-fragment-limit": "10000" },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID: "large-admin-scope", binding: admin.binding, method: "client.getAction", params: { actionID: action.id } }) });
  const adminID = adminInitial.headers.get("harness-fragment-id"), adminFirst = Buffer.from(await adminInitial.arrayBuffer()); assert(adminID);
  const unscoped = structuredClone(entries); unscoped[2]!.grant.managedPrincipalIDs = []; auth.replace(unscoped);
  const adminResume = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-token" }, body: JSON.stringify({ id: adminID, offset: adminFirst.length }) });
  assert.equal(adminResume.status, 403, "scope is checked even when SQLite is unchanged"); auth.replace(entries);
  const epoch = observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  const attached = new SQLiteStore(databasePath, { coordinatorEpoch: epoch });
  try {
    const queries = createQueryAccess(attached);
    const original = { protocolVersion: "harness/1" as const, requestID: "same-connection-change", binding: client.binding,
      method: "client.getAction" as const, params: { actionID: action.id as string } };
    const descriptor = queries.prepareFragmentAuthorization(original, view, entries[0]!.grant);
    attached.commit(batch("same-connection-change", [write("UPDATE runs SET principal_id=? WHERE id=?", ["bob", run.runID])]));
    assert.throws(() => queries.authorizeFragmentDescriptor(original, descriptor, entries[0]!.grant),
      (error: unknown) => !!error && typeof error === "object" && "info" in error && (error.info as { code?: string }).code === "FORBIDDEN");
    attached.commit(batch("same-connection-restore", [write("UPDATE runs SET principal_id=? WHERE id=?", ["alice", run.runID])]));
  } finally { attached.close(); }
  const externalInitial = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token", "harness-fragment-version": "2", "harness-fragment-limit": "10000" },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID: "large-external-change", binding: client.binding, method: "client.getAction", params: { actionID: action.id } }) });
  const externalID = externalInitial.headers.get("harness-fragment-id"), externalFirst = Buffer.from(await externalInitial.arrayBuffer()); assert(externalID);
  const external = new DatabaseSync(databasePath); external.prepare("UPDATE runs SET principal_id=? WHERE id=?").run("bob", run.runID); external.close();
  const changedOwner = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" }, body: JSON.stringify({ id: externalID, offset: externalFirst.length }) });
  assert.equal(changedOwner.status, 403, "another SQLite connection changes the authorized owner without a revision increment");
  t.diagnostic(JSON.stringify({ actionID: action.id, reportBytes: Buffer.byteLength(JSON.stringify(report)), responseBudget: 10000, unrelatedWrites: writes, elapsedMs: performance.now() - started }));
});
