import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { ManualClock } from "./fixtures/control.js";
import { agentRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 durable original report survives revoked worker report permission during recovery", { timeout: 25000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-spool-revocation-")), databasePath = join(directory, "db.sqlite"),
    spoolDirectory = join(directory, "node"), providerPath = join(directory, "provider.sqlite");
  const clock = new ManualClock(1000), credentials = nodeCredentials(), auth = new StaticAuthentication(credentials);
  const service = await startCoordinator({ databasePath, authentication: auth, node: { clock, sessionTTLms: 2000, assignmentTTLms: 1000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  let rejectInitial = true;
  const requests: Array<{ nodeID: string; incarnation: string; actionID: string; attemptID: string; assignmentID: string; phase: string;
    grant: { nodeID: string; incarnation: string; workerPrincipalID: string; epoch: number }; report: unknown; observationOnly?: boolean }> = [];
  let forbiddenRecoveries = 0;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
    if (request.method === "reportAction") {
      requests.push(request.params);
      if (rejectInitial) { outgoing.writeHead(413, { "content-type": "application/json" }); outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: null, binding: null, ok: false,
        error: { code: "LIMIT_EXCEEDED", message: "injected staging failure", details: null, disposition: "rejected", retryAfterMs: null } })); return; }
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) if (value !== undefined && name !== "host" && name !== "content-length") headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    const text = await response.text();
    if (request.method === "reportAction" && request.params.observationOnly === true && response.status === 403 && JSON.parse(text).error.code === "FORBIDDEN") forbiddenRecoveries++;
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(text);
  })().catch(() => outgoing.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening"); const address = proxy.address(); assert(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`, children: ChildProcess[] = [];
  const start = () => { const child = fork(fileURLToPath(new URL("./fixtures/t20-spool-worker.ts", import.meta.url)), [endpoint, spoolDirectory, providerPath],
    { execArgv: ["--import", "tsx"], windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] }); children.push(child); return child; };
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { rejectInitial = false; auth.replace(credentials); for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
    await client.close(); observer.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); });
  const firstWorker = start();
  await eventually(() => observer.query("SELECT incarnation FROM node_sessions WHERE node_id='node-a' AND state='online'")[0] ?? false, "first worker registration", 5000);
  const run = await client.client.submit({ requestKey: "spool-auth-recovery", agent: agentRef, input: null, config: null });
  await eventually(() => requests.length > 0, "original report durably spooled before failed send", 5000); const original = requests[0]!;
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [original.actionID])[0]!.n, 0);
  const originalSession = observer.query("SELECT expires_at FROM node_sessions WHERE incarnation=?", [original.incarnation])[0]!;
  const exited = once(firstWorker, "exit"); firstWorker.kill("SIGKILL"); await exited;
  clock.advance(Math.max(0, Number(originalSession.expires_at) - clock.now()) + 1);
  rejectInitial = false;
  const restricted = structuredClone(credentials); restricted[1]!.grant.nodeOperations = restricted[1]!.grant.nodeOperations!.filter(method => method !== "report"); auth.replace(restricted);
  start();
  await eventually(() => forbiddenRecoveries > 0, "recovery denied after worker report permission revoked", 5000);
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [original.actionID])[0]!.n, 0);
  const provider = new ExternalEffectStore(providerPath); try { assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1); } finally { provider.close(); }
  const denied = requests.find(request => request.observationOnly === true)!;
  assert.equal(denied.incarnation, original.incarnation); assert.equal(denied.attemptID, original.attemptID); assert.deepEqual(denied.report, original.report);
  auth.replace(credentials);
  const stored = await eventually(() => observer.query("SELECT id,attempt_id,report_json,authority_json FROM action_reports WHERE action_id=?", [original.actionID])[0] ?? false, "original report recovered after permission restoration", 5000);
  assert.equal(stored.attempt_id, original.attemptID); assert.equal(stored.authority_json, null); assert.deepEqual(JSON.parse(stored.report_json as string), original.report);
  const observation = await eventually(() => observer.query("SELECT snapshot_json FROM action_observations WHERE source_id=?", [stored.id as string])[0] ?? false, "late original observation", 5000);
  const result = JSON.parse(observation.snapshot_json as string); assert.equal(result.acceptedAsOutcome, false); assert.deepEqual(result.reported, (original.report as { value: unknown }).value);
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [original.actionID])[0]!.n, 1);
  const finalProvider = new ExternalEffectStore(providerPath); try { assert.equal(finalProvider.records().effects.length, 1); assert.equal(finalProvider.records().requests.length, 1); } finally { finalProvider.close(); }
  for (const item of requests) { assert.equal(item.actionID, original.actionID); assert.equal(item.attemptID, original.attemptID); assert.equal(item.assignmentID, original.assignmentID);
    assert.equal(item.nodeID, original.nodeID); assert.equal(item.incarnation, original.incarnation); assert.equal(item.phase, original.phase); assert.equal(item.grant.epoch, original.grant.epoch);
    assert.equal(item.grant.workerPrincipalID, original.grant.workerPrincipalID); assert.deepEqual(item.report, original.report); }
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: original.actionID, attemptID: original.attemptID, incarnation: original.incarnation,
    epoch: original.grant.epoch, forbiddenRecoveries, reports: requests.length, actionReports: 1, providerEffects: 1, authority: "observation-only" }));
});
