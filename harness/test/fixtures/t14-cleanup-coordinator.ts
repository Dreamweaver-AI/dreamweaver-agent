import assert from "node:assert/strict";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../../src/bootstrap.js";
import { harnessError } from "../../src/contract/index.js";
import { StaticAuthentication } from "../../src/message/index.js";
import { SQLiteStore, type CommitBatch } from "../../src/persistence/index.js";
import { ManualClock } from "./control.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./node.js";

// This fault barrier exists only in this subprocess fixture. Production entry
// points receive no fault controls and the recovery process installs no barrier.
const [databasePath, mode, providerURL] = process.argv.slice(2);
const nestedRef = { id: "test.t14-cleanup", version: "1" };
const grandRef = { id: "test.t14-grandchild", version: "1" };
const credentials = nodeCredentials();
for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: nestedRef.id }, { kind: "agent", id: grandRef.id });
credentials[0]!.grant.operations.push("client.getAction", "client.requestCancel", "client.getRunByRequestKey", "client.getCommand");
const clock = new ManualClock(1000);
const server = await startCoordinator({ databasePath: databasePath!, authentication: new StaticAuthentication(credentials),
  node: { clock, sessionTTLms: 60_000, assignmentTTLms: 10_000, heartbeatMs: 100, pollMs: 2 } });
if (mode === "recover") {
  process.send?.({ phase: "recover", pid: process.pid, endpoint: server.endpoint });
} else {
  assert.equal(mode, "prepare"); assert(providerURL);
  const observer = new SQLiteStore(databasePath!, { readOnly: true });
  let grandID = "", partialActionID = "", blockedBatches = 0;
  const commit = SQLiteStore.prototype.commit;
  SQLiteStore.prototype.commit = function(batch: CommitBatch) {
    if (batch.kind === "cancel.action_cleanup" && grandID) {
      const row = observer.query("SELECT run_id FROM actions WHERE id=?", [batch.subjectID])[0];
      if (row?.run_id === grandID) {
        if (partialActionID) { blockedBatches++; throw harnessError("REVISION_CONFLICT", "T14 fixture holds the next descendant cleanup batch"); }
        const result = commit.call(this, batch);
        partialActionID = batch.subjectID;
        return result;
      }
    }
    return commit.call(this, batch);
  };
  async function retry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await call(); }
      catch (error) {
        if (!(error instanceof HarnessError) || error.info.code !== "TRANSPORT_UNCERTAIN" || attempt >= 4) throw error;
        await new Promise<void>(resolve => setTimeout(resolve, 20));
      }
    }
  }
  const worker = await retry(() => connectHarness({ endpoint: server.endpoint, tokenProvider: () => "worker-token" }));
  const client = await retry(() => connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 2, actions: 1 } });
  const descendantNode = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  let finishMiddle!: () => void, effectReceived = false;
  const middleGate = new Promise<void>(resolve => { finishMiddle = resolve; });
  descendantNode.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    const response = await fetch(`${providerURL}/effects`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: context.actionID, value: input,
        writer: { attemptID: context.attemptID,
          epoch: observer.query("SELECT epoch FROM business_attempts WHERE id=?", [context.attemptID])[0]!.epoch, pid: process.pid } }) });
    assert.equal(response.status, 200);
    effectReceived = true;
    // A real request is already committed independently. Killing this process
    // terminates its uncooperative writer without manufacturing a result.
    await new Promise<void>(() => {});
    return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state: null },
      actions: [{ key: "middle", kind: "agent", target: nestedRef, input: "middle", config: null }], wait: { all: ["middle"] } };
    await new Promise<void>(() => {});
    return { kind: "complete", outcome: { kind: "succeeded", value: "unreachable" }, remainingActions: "cancel" };
  } });
  node.registerAgent({ ref: nestedRef, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state: null },
      actions: [{ key: "grand", kind: "agent", target: grandRef, input: "grand", config: null }], wait: { all: ["grand"], timeoutMs: 0 } };
    await middleGate;
    return { kind: "complete", outcome: { kind: "succeeded", value: "middle-result" }, remainingActions: "cancel" };
  } });
  descendantNode.registerAgent({ ref: grandRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [
      { key: "first", kind: "capacity", target: capacityRef, input: "first", config: null },
      { key: "second", kind: "capacity", target: capacityRef, input: "second", config: null },
    ], wait: { all: ["first", "second"] } };
  } });
  await node.start(); await descendantNode.start();
  const receipt = await retry(() => client.client.submit({ requestKey: "t14-process-tree", agent: agentRef, input: null, config: null,
    limits: { maxDepth: 2, maxActions: 4, maxFrames: 3, maxExecutionsPerAction: 1 } }));
  const middle = await eventually(() => observer.query("SELECT child_run_id FROM remote_run_links WHERE action_id IN (SELECT id FROM actions WHERE run_id=?)", [receipt.runID])[0], "middle mapping", 10_000);
  const grand = await eventually(() => observer.query("SELECT child_run_id FROM remote_run_links WHERE action_id IN (SELECT id FROM actions WHERE run_id=?)", [middle.child_run_id as string])[0], "grand mapping", 10_000);
  grandID = grand.child_run_id as string;
  try { await eventually(() => effectReceived, "grandchild independent effect", 10_000); }
  catch (error) {
    process.stderr.write(JSON.stringify({ runs: observer.query("SELECT id,json_extract(snapshot_json,'$.blocked') blocked FROM runs"),
      actions: observer.query("SELECT id,outcome_json FROM actions"), work: observer.query("SELECT kind,stage,subject_id FROM work_items") }));
    throw error;
  }
  finishMiddle();
  await eventually(() => Boolean(partialActionID) && blockedBatches > 0, "one descendant batch committed and next held", 10_000);
  await retry(() => client.client.requestCancel({ requestKey: "t14-process-cancel", runID: receipt.runID, reason: "later root cancellation" }));
  await eventually(() => [receipt.runID, grandID].every(id => {
    const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [id])[0];
    return row && JSON.parse(row.snapshot_json as string).outcome?.kind === "cancelled";
  }), "root and grandchild control settled", 10_000);
  process.send?.({ phase: "boundary", pid: process.pid, endpoint: server.endpoint, rootID: receipt.runID,
    middleID: middle.child_run_id, grandID, partialActionID, blockedBatches });
}
