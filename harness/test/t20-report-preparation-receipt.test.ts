import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { canonicalJson, type Json } from "../src/contract/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const legacy of [false, true]) test(`T20 report preparation ${legacy ? "legacy" : "digest"} receipt preserves original identity`, { timeout: 15000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10000, assignmentTTLms: 2000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction"); f.auth.replace(credentials);
  const originalQuery = SQLiteStore.prototype.query, originalCommit = SQLiteStore.prototype.commit;
  let injected = false, batch: CommitBatch | undefined, writer: SQLiteStore | undefined;
  t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, ...args: Parameters<SQLiteStore["query"]>) {
    const [sql, params] = args;
    const rows = originalQuery.apply(this, args);
    // Isolated test fault: exercise the legacy-format selection without
    // modifying an already committed receipt or any production database.
    if (legacy && !injected && sql === "SELECT request_json FROM history WHERE operation_id=?" && rows.length === 0
        && typeof params?.[0] === "string" && params[0].startsWith("report.prepare:")) {
      injected = true; return [{ request_json: '{"payload":{}}' }];
    }
    return rows;
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, value: CommitBatch) {
    const result = originalCommit.call(this, value);
    if (value.kind === "report.preparation_created") { batch = value; writer = this; }
    return result;
  });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } }); let executions = 0;
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() {
    executions++; return { payload: { kind: "succeeded", value: "original" }, evidence: { source: "original" }, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start"
    ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }
    : { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start(); const run = await client.client.submit({ requestKey: `preparation-${legacy}`, agent: agentRef, input: null, config: null });
  const action = await eventually(() => {
    const row = f.observer.query("SELECT id,snapshot_json FROM actions WHERE run_id=?", [run.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).outcome ? row : false;
  }, "report settled", 10000);
  assert(batch && writer); const original = batch, store = writer;
  const history = f.observer.query("SELECT request_json FROM history WHERE operation_id=?", [original.operationID])[0]!;
  const recorded = JSON.parse(history.request_json as string);
  const job = f.observer.query("SELECT j.payload_json FROM validation_jobs j JOIN prepare_rounds q ON q.id=j.round_id WHERE q.owner_kind='report' AND q.owner_id=?", [recorded.reportID])[0]!;
  const payload = JSON.parse(job.payload_json as string);
  if (legacy) { assert(injected); assert.deepEqual(recorded.payload, payload); }
  else {
    assert.equal(recorded.version, "sha256-v1"); assert(!Object.hasOwn(recorded, "payload"));
    assert.equal(recorded.payloadDigest, createHash("sha256").update(canonicalJson(payload)).digest("hex"));
  }
  const replay = originalCommit.call(store, original); assert.equal(replay.operationID, original.operationID);
  const changed = structuredClone(original);
  if (legacy) (changed.request as { payload: { value: Json } }).payload.value = "changed";
  else {
    const changedPayload = structuredClone(payload); changedPayload.value = "changed";
    (changed.request as { payloadDigest: string }).payloadDigest = createHash("sha256").update(canonicalJson(changedPayload)).digest("hex");
  }
  assert.throws(() => originalCommit.call(store, changed), (error: unknown) => (error as { info?: { code?: string } }).info?.code === "REQUEST_CONFLICT");
  assert.equal(f.observer.query("SELECT COUNT(*) n FROM prepare_rounds WHERE owner_kind='report' AND owner_id=?", [recorded.reportID])[0]!.n, 1);
  assert.equal(executions, 1);
  await worker.close(); await client.close(); await f.restart();
  const restarted = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.deepEqual((await restarted.client.getAction({ actionID: action.id as string })).outcome, { kind: "succeeded", value: "original" });
  assert.equal(f.observer.query("SELECT request_json FROM history WHERE operation_id=?", [original.operationID])[0]!.request_json, history.request_json);
});
