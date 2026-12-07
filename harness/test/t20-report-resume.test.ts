import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";
import { readStoredReport } from "./fixtures/report.js";

function deferred<T>() { let resolve!: (value: T) => void; return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) }; }

test("legal report resumes its confirmed offset across a five-second call deadline", { timeout: 25000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-report-resume-red-")), databasePath = join(directory, "coordinator.sqlite");
  const effects = new DatabaseSync(join(directory, "effects.sqlite")); effects.exec("CREATE TABLE effects(action TEXT, attempt TEXT) STRICT");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials),
    limits: { maxPayloadBytes: 10000, maxValueBytes: 2_000_000, maxFrameBytes: 4_000_000, maxResponseBytes: 10000 },
    node: { sessionTTLms: 120_000, assignmentTTLms: 3_000, heartbeatMs: 1_000, pollMs: 5 } });
  const coordinator = new DatabaseSync(databasePath, { readOnly: true });
  const blocked = deferred<void>(), retry = deferred<{ id: string; offset: number; digest: string; expiry: number }>(), release = deferred<void>();
  const frames: { id: string; offset: number; digest: string; expiry: number }[] = [];
  const trace: { path: string; method?: string; status?: number; responseVersion?: string }[] = [];
  let firstFinalHeld = false;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
      const item: { path: string; method?: string; status?: number; responseVersion?: string } = { path: incoming.url ?? "" };
      if (incoming.url === "/v1/node") { try { item.method = (JSON.parse(body.toString()) as { method?: string }).method; } catch { /* Diagnostic only. */ } }
      trace.push(item);
      if (incoming.url === "/v2/node-request-fragment") {
        const fragment = { id: String(incoming.headers["harness-transfer-id"]), offset: Number(incoming.headers["harness-fragment-offset"]), digest: String(incoming.headers["harness-fragment-sha256"]), expiry: Number(incoming.headers["harness-node-report-expires-at"]) };
        frames.push(fragment);
        if (firstFinalHeld) { retry.resolve(fragment); await release.promise; }
        else if (fragment.offset > 0) { firstFinalHeld = true; blocked.resolve(); await release.promise; outgoing.destroy(); return; }
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(incoming.headers)) if ((name === "authorization" || name === "content-type" || name.startsWith("harness-")) && typeof value === "string") headers[name] = value;
      const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
      item.status = response.status; item.responseVersion = response.headers.get("harness-fragment-version") ?? undefined;
      const returned = Buffer.from(await response.arrayBuffer()), responseHeaders: Record<string, string> = {};
      for (const [name, value] of response.headers) if (name === "content-type" || name.startsWith("harness-")) responseHeaders[name] = value;
      outgoing.writeHead(response.status, responseHeaders); outgoing.end(returned);
    } catch { outgoing.destroy(); }
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { release.resolve(); await worker.close({ timeoutMs: 100 }); await client.close(); coordinator.close(); await service.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); effects.close(); rmSync(directory, { recursive: true, force: true }); });
  const errors: string[] = [];
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError(error) { errors.push(`${error.code}:${error.message}`); } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    effects.prepare("INSERT INTO effects VALUES(?,?)").run(context.actionID, context.attemptID);
    return { payload: { kind: "succeeded", value: "r".repeat(1_100_000) }, evidence: { receipt: "independent" }, measurements: [{ name: "performed", value: 1, unit: null }] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } };
  } });
  await node.start(); const run = await client.client.submit({ requestKey: "report-resume-red", agent: agentRef, input: null, config: null });
  await blocked.promise;
  const next = await retry.promise;
  assert.equal(effects.prepare("SELECT COUNT(*) n FROM effects").get()!.n, 1);
  const first = frames[0]!;
  t.diagnostic(JSON.stringify({ first, next, independentEffects: 1 }));
  assert.equal(next.id, first.id, "same report must retain its transfer identity across the bounded call deadline");
  assert.equal(next.digest, first.digest);
  assert.equal(next.offset, 1_048_576, "retry must begin at the confirmed offset");
  assert(next.expiry > first.expiry, "the final attempt must carry the newer confirmed lease deadline");
  release.resolve();
  const row = await eventually(() => coordinator.prepare("SELECT * FROM action_reports").get() ?? false, "original report persisted", 15_000);
  assert.notEqual(row.authority_json, null, "a renewed eligible lease must remain authoritative");
  const stored = readStoredReport(coordinator, row);
  assert.deepEqual(stored, { kind: "report", value: {
    payload: { kind: "succeeded", value: "r".repeat(1_100_000) },
    evidence: { receipt: "independent" }, measurements: [{ name: "performed", value: 1, unit: null }],
  } });
  assert.equal(coordinator.prepare("SELECT COUNT(*) n FROM action_reports").get()!.n, 1);
  assert.equal(effects.prepare("SELECT COUNT(*) n FROM effects").get()!.n, 1);
  try {
    await eventually(() => {
      return !!coordinator.prepare("SELECT id FROM actions WHERE id=? AND outcome_json IS NOT NULL").get(row.action_id as string);
    }, "authoritative report settlement", 15_000);
  } catch (error) {
    t.diagnostic(JSON.stringify({ errors: [...new Set(errors)], work: coordinator.prepare("SELECT kind,stage FROM work_items").all(),
      validations: coordinator.prepare("SELECT state FROM validation_jobs").all(), reports: coordinator.prepare("SELECT state FROM report_processing").all(), trace: trace.slice(-60) }));
    throw error;
  }
  t.diagnostic(JSON.stringify({ stage: "report settled; starting SDK getAction", sizes: coordinator.prepare("SELECT length(CAST(snapshot_json AS BLOB)) AS action_snapshot, length(CAST(request_json AS BLOB)) AS action_request, length(CAST(outcome_json AS BLOB)) AS action_outcome FROM actions WHERE id=?").get(row.action_id as string),
    runs: coordinator.prepare("SELECT length(CAST(snapshot_json AS BLOB)) AS snapshot FROM runs").all() }));
  const view = await client.client.getAction({ actionID: row.action_id as string });
  t.diagnostic("SDK getAction query completed");
  assert.equal(view.runID, run.runID);
  assert.deepEqual(view.outcome, { kind: "succeeded", value: "r".repeat(1_100_000) });
  const samples = coordinator.prepare("SELECT m.sample_json FROM action_measurements m JOIN action_observations o ON o.id=m.observation_id WHERE o.action_id=? ORDER BY m.ordinal").all(row.action_id as string);
  assert.deepEqual(samples.map(sample => JSON.parse(sample.sample_json as string)), [{ name: "performed", value: 1, unit: null }]);
});
