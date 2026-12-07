import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { canonicalJson } from "../src/contract/index.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, rejects } from "./fixtures/node.js";

test("T20 initial frame is checked before Run admission at the UTF-8 byte boundary", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-start-frame-"));
  const databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getCommand");
  const auth = new StaticAuthentication(credentials);
  const options = { databasePath, authentication: auth, limits: { maxFrameBytes: 512, maxValueBytes: 4096 },
    node: { sessionTTLms: 10000, assignmentTTLms: 2000, heartbeatMs: 200, pollMs: 5 } };
  let service = await startCoordinator(options);
  let worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  let client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  let observer = new SQLiteStore(databasePath, { readOnly: true });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  let invoked = 0;
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    invoked++;
    return { kind: "complete", outcome: { kind: "succeeded", value: "ok" }, remainingActions: "cancel" };
  } });
  await node.start();
  const info = await client.getInfo();
  const uuid = "00000000-0000-0000-0000-000000000000";
  const initial = { frameID: uuid, run: { id: uuid, rootID: uuid, parentActionID: null, agent: agentRef,
    input: "", config: null, limits: info.defaultLimits }, continuation: { entry: "start", state: null }, wake: { kind: "start" } };
  const remaining = info.maxFrameBytes - Buffer.byteLength(canonicalJson(initial), "utf8");
  assert(remaining > 2);
  const exact = "x".repeat(remaining), over = `${"x".repeat(remaining - 2)}界`;
  assert.equal(Buffer.byteLength(canonicalJson({ ...initial, run: { ...initial.run, input: exact } }), "utf8"), 512);
  assert.equal(Buffer.byteLength(canonicalJson({ ...initial, run: { ...initial.run, input: over } }), "utf8"), 513);
  const accepted = await client.client.submit({ requestKey: "frame-exact", agent: agentRef, input: exact, config: null });
  const frame = await eventually(() => observer.query("SELECT id,input_json FROM frames WHERE run_id=?", [accepted.runID])[0], "accepted initial frame");
  assert.equal(Buffer.byteLength(frame.input_json as string, "utf8"), 512);
  await assert.rejects(client.client.submit({ requestKey: "frame-over", agent: agentRef, input: over, config: null }), rejects("LIMIT_EXCEEDED"));
  const rejected = await client.client.getCommand({ requestKey: "frame-over" });
  assert.equal(rejected?.status, "rejected");
  assert.equal(rejected?.error?.code, "LIMIT_EXCEEDED");
  assert.equal(observer.query("SELECT count(*) n FROM runs")[0]!.n, 1);
  assert.equal(observer.query("SELECT count(*) n FROM frames")[0]!.n, 1);
  await eventually(() => invoked === 1, "accepted frame Driver execution");
  assert.equal(invoked, 1);
  await worker.close(); await client.close(); observer.close(); await service.close();
  service = await startCoordinator(options);
  worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  observer = new SQLiteStore(databasePath, { readOnly: true });
  await assert.rejects(client.client.submit({ requestKey: "frame-over", agent: agentRef, input: over, config: null }), rejects("LIMIT_EXCEEDED"));
  assert.deepEqual(await client.client.getCommand({ requestKey: "frame-over" }), rejected);
  assert.equal(observer.query("SELECT count(*) n FROM runs")[0]!.n, 1);
  t.diagnostic(JSON.stringify({ requestKeys: ["frame-exact", "frame-over"], runID: accepted.runID, frameID: frame.id,
    acceptedBytes: 512, rejectedBytes: 513, runCount: 1, rejectedStatus: rejected?.status, invoked }));
});
