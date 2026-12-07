import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 a large Driver completion remains complete and queryable after cancellation", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-run-response-"));
  const databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.requestCancel", "client.getHistory");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2048, maxValueBytes: 8192 },
    node: { sessionTTLms: 10000, assignmentTTLms: 2000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  let calls = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) {
    calls++;
    return { kind: "complete", outcome: { kind: "failed", error: { code: "FAIL", message: run.input === "small" ? "small" : "界".repeat(1000), details: null } }, remainingActions: "cancel" };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "large-driver-completion", agent: agentRef, input: null, config: null });
  const state = await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    const view = row && JSON.parse(row.snapshot_json as string);
    return view && (view.outcome || view.blocked) ? view : false;
  }, "Driver completion decision");
  t.diagnostic(JSON.stringify({ requestKey: "large-driver-completion", runID: receipt.runID, outcome: state.outcome?.kind,
    runBytes: Buffer.byteLength(JSON.stringify(state)), driverCalls: calls }));
  const view = await client.client.getRun({ runID: receipt.runID });
  assert.equal(view.blocked, null);
  assert.equal(view.outcome?.kind, "failed"); assert.equal(view.outcome.error.message, "界".repeat(1000));
  assert.equal(calls, 1);
  const frame = observer.query("SELECT id,state FROM frames WHERE run_id=?", [receipt.runID])[0]!;
  assert.equal(frame.state, "committed");
  assert.equal(observer.query("SELECT count(*) AS n FROM history WHERE subject_id=? AND type IN ('run.completed','run.decision_committed')", [receipt.runID])[0]!.n, 2);
  assert.equal(observer.query("SELECT state FROM driver_jobs WHERE id=?", [frame.id as string])[0]!.state, "accepted");
  assert.equal(observer.query("SELECT count(*) AS n FROM frame_candidates WHERE frame_id=?", [frame.id as string])[0]!.n, 1);
  let cursor: string | undefined; const events: string[] = [];
  do { const records = await client.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 10, ...(cursor ? { cursor } : {}) });
    events.push(...records.items.map(record => record.type)); cursor = records.nextCursor ?? undefined; } while (cursor);
  assert(events.includes("run.decision_committed")); assert(events.includes("run.completed"));
  const cancellation = await client.client.requestCancel({ requestKey: "cancel-large-driver", runID: receipt.runID, reason: "stop" });
  assert.equal(cancellation.outcome?.kind, "failed"); assert.equal(cancellation.outcome.error.message, "界".repeat(1000));
  assert.equal(calls, 1);
  const small = await client.client.submit({ requestKey: "small-driver-completion", agent: agentRef, input: "small", config: null });
  await eventually(() => {
    const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [small.runID])[0];
    const value = row && JSON.parse(row.snapshot_json as string);
    return value?.outcome ? value : false;
  }, "small Driver completion");
  const normal = await client.client.getRun({ runID: small.runID });
  assert.equal(normal.outcome?.kind, "failed");
  assert.equal(normal.blocked, null);
  assert.equal(calls, 2);
});
