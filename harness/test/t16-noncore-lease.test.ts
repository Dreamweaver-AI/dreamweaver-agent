import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { LeaseClock } from "../src/capacity/lease-clock.js";
import { type RunView } from "../src/contract/index.js";
import { BusinessLeaseService } from "../src/execution/lease.js";
import { createRunService } from "../src/execution/run.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { eventually } from "./fixtures/node.js";
import { batch, write } from "./fixtures/storage.js";

for (const boundary of ["before", "after", "rollback"] as const) test(`T16 non-Core lease.renew ${boundary} COMMIT keeps identity and confirmed lifetime`, { timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t16-noncore-lease-")), clock = new ManualClock(1000);
  const store = new SQLiteStore(join(directory, "coordinator.sqlite"), { clock });
  const runs = createRunService(store, { clock, pollMs: 1, prepareTimeoutMs: 1000, retryAfterMs: 1,
    maxFrameBytes: 1_000_000, maxValueBytes: 100_000, maxResponseBytes: 4_194_304, authorizePrincipal() {}, authorizeWorker() {} });
  let local: LeaseClock | undefined;
  t.after(() => { local?.abort(); runs.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const run: RunView = { id: "lease-run", rootID: "lease-run", parentActionID: null, revision: 0, agent: { id: "test.agent", version: "1" },
    input: null, config: null, lifecycle: "suspended", continuation: { entry: "next", state: null }, wait: null, outcome: null,
    cancelRequested: false, cancellation: null, blocked: null,
    limits: { maxDepth: 1, maxActions: 2, maxFrames: 2, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null },
    rootActionCount: 0, frameCount: 0, createdAt: 1000, updatedAt: 1000, completedAt: null };
  store.commit(batch("lease-fixture", [
    write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json) VALUES(?,?,?,?,?)", [run.id, "alice", 0, 0, { json: run as never }]),
    ...["a", "b"].map(id => write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)",
      [`inc-${id}`, `node-${id}`, `worker-${id}`, "online", 10000, 1000, { json: {} }])),
  ]));
  const leases = new BusinessLeaseService(store, { clock, ttlMs: 500 });
  const initial = leases.claim({ kind: "run", subjectID: run.id, nodeID: "node-a", workerPrincipalID: "worker-a", incarnation: "inc-a", claimRequestID: "claim-original" });
  assert(initial); assert.equal(initial.expiresAt, 1500);
  local = new LeaseClock(1000, 500, 10, () => clock.now());
  runs.start();
  clock.advance(200);
  const request = { ...initial, renewRequestID: `original-renew-${boundary}` }, oldEpoch = store.coordinatorEpoch;
  const commit = store.commit.bind(store), exec = DatabaseSync.prototype.exec;
  let armed = false, injected = false, rollbackFailed = false, operationID = "", oldConnection: DatabaseSync | undefined;
  t.mock.method(store, "commit", (input: CommitBatch) => {
    if (!injected && input.kind === "lease.renew") { armed = true; operationID = input.operationID; }
    try { return commit(input); } finally { armed = false; }
  });
  t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
    if (sql === "COMMIT" && armed) {
      armed = false; injected = true; oldConnection = this;
      if (boundary === "after") exec.call(this, sql);
      throw new Error(`injected lease.renew ${boundary} COMMIT`);
    }
    if (sql === "ROLLBACK" && boundary === "rollback" && this === oldConnection && !rollbackFailed) {
      rollbackFailed = true; throw new Error("injected lease.renew rollback failure leaves the original transaction open");
    }
    return exec.call(this, sql);
  });
  assert.throws(() => leases.renew(request), (error: any) => error.info?.disposition === "uncertain" && error.info?.details?.operationID === operationID);
  assert(injected); assert(operationID); assert.equal(store.requiresRecovery, true);
  assert.equal(store.unresolvedCommit?.operationID, operationID);
  assert.equal((store.unresolvedCommit?.request as typeof request).renewRequestID, request.renewRequestID);
  assert.equal(initial.expiresAt, 1500, "an unknown renewal never updates the caller's confirmed grant");
  local.disconnect(); assert.equal(local.canOperate(), false); assert.equal(local.signal.aborted, false);
  if (boundary === "rollback") assert.equal(rollbackFailed, true);
  await eventually(() => !store.requiresRecovery && store.coordinatorEpoch === oldEpoch + 1, "continuous authoritative store reopens after lease renewal uncertainty");
  assert.throws(() => oldConnection!.prepare("SELECT 1").get(), "original SQLite connection is closed before unfreezing");
  const beforeRetry = store.query("SELECT operation_id,request_json,result_json FROM history WHERE type='lease.renew'");
  const authoritativeExpiry = store.query("SELECT expires_at FROM business_leases WHERE kind='run' AND subject_id=?", [run.id])[0]!.expires_at;
  assert.equal(authoritativeExpiry, boundary === "after" ? 1700 : 1500);
  assert.equal(beforeRetry.length, boundary === "after" ? 1 : 0, "recovery does not automatically replay or manufacture a lease renewal");
  if (boundary === "after") assert.equal(beforeRetry[0]!.operation_id, operationID);
  assert.equal(local.canOperate(), false, "storage recovery alone never reconnects a business context");
  clock.advance(50);
  const renewed = leases.renew(request);
  assert.equal(renewed.epoch, initial.epoch); assert.equal(renewed.expiresAt, boundary === "after" ? 1700 : 1750);
  const renewalSentAt = boundary === "after" ? 1200 : 1250;
  assert.equal(local.confirmRenewal(renewalSentAt, 500), true);
  assert.equal(await local.reconnect(async () => { leases.assert(renewed); return true; }), true);
  assert.equal(local.canOperate(), true);
  clock.advance(20);
  assert.deepEqual(leases.renew(request), renewed, "same renewRequestID returns the original confirmed deadline without extending it");
  const receipts = store.query("SELECT operation_id,request_json,result_json FROM history WHERE type='lease.renew'");
  assert.equal(receipts.length, 1); assert.equal(receipts[0]!.operation_id, operationID);
  assert.deepEqual(JSON.parse(receipts[0]!.request_json as string), request);
  assert.deepEqual(JSON.parse(receipts[0]!.result_json as string), renewed);
  clock.advance(renewed.expiresAt - 10 - clock.now());
  assert.equal(local.canOperate(), false); assert.equal(local.signal.aborted, true);
  leases.assert(renewed); // The server's remaining margin cannot revive the expired local context.
  assert.equal(local.confirmRenewal(renewalSentAt, 500), false);
  assert.equal(await local.reconnect(async () => true), false);
  clock.advance(11);
  const fenced = (error: any) => error.info?.code === "EXECUTION_FENCED";
  assert.throws(() => leases.assert(initial), fenced); assert.throws(() => leases.assert(renewed), fenced);
  assert.throws(() => leases.renew(request), fenced, "a saved renewal receipt does not revive an expired grant");
  const replacement = leases.claim({ kind: "run", subjectID: run.id, nodeID: "node-b", workerPrincipalID: "worker-b", incarnation: "inc-b", claimRequestID: "replacement-claim" });
  assert(replacement); assert(replacement.epoch > renewed.epoch);
  assert.throws(() => leases.renew(request), fenced, "old renewal cannot replace the new owner");
  leases.assert(replacement);
  assert.equal(store.query("SELECT epoch FROM business_leases WHERE kind='run' AND subject_id=?", [run.id])[0]!.epoch, replacement.epoch);
  assert.equal(store.query("SELECT operation_id FROM history WHERE type='lease.renew'").length, 1);
  t.diagnostic(JSON.stringify({ boundary, originalOperationID: operationID, renewRequestID: request.renewRequestID,
    oldCoordinatorEpoch: oldEpoch, recoveredCoordinatorEpoch: store.coordinatorEpoch, originalDeadline: initial.expiresAt,
    confirmedDeadline: renewed.expiresAt, originalOwnerEpoch: initial.epoch, replacementOwnerEpoch: replacement.epoch, rollbackFailed }));
});
