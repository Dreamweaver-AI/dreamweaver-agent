import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fork } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { BusinessLeaseService } from "../src/execution/lease.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { migrate } from "../src/persistence/migrations.js";
import { ManualClock } from "./fixtures/control.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";
import { batch, seed, write } from "./fixtures/storage.js";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "harness-t07-lease-"));
  const clock = new ManualClock(1000);
  const store = new SQLiteStore(join(directory, "db.sqlite"), { clock });
  seed(store);
  store.commit(batch("nodes", [
    write("INSERT INTO node_sessions (incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES (?,?,?,?,?,?,?)", ["inc-a", "node-a", "worker-a", "online", 10000, 1000, { json: {} }]),
    write("INSERT INTO node_sessions (incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES (?,?,?,?,?,?,?)", ["inc-b", "node-b", "worker-b", "online", 10000, 1000, { json: {} }]),
  ]));
  const leases = new BusinessLeaseService(store, { clock, ttlMs: 500 });
  return { directory, clock, store, leases, close() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

const actionA = { kind: "action" as const, subjectID: "action-1", nodeID: "node-a", incarnation: "inc-a", workerPrincipalID: "worker-a", claimRequestID: "claim-a" };
const actionB = { ...actionA, nodeID: "node-b", incarnation: "inc-b", workerPrincipalID: "worker-b", claimRequestID: "claim-b" };
const runA = { ...actionA, kind: "run" as const, subjectID: "run-1", claimRequestID: "run-claim" };

test("T07 lost claim response replays the original Action attempt and expiry without extending it", t => {
  const f = fixture(); t.after(() => f.close());
  const first = f.leases.claim(actionA); assert(first);
  assert(first.attemptID); assert.equal(first.attemptNumber, 1);
  f.clock.advance(200);
  assert.deepEqual(f.leases.claim(actionA), first);
  assert.throws(() => f.leases.claim({ ...actionA, subjectID: "other" }));
  assert.equal(f.leases.claim(actionB), null);
  f.clock.advance(300);
  assert.throws(() => f.leases.claim(actionA));
  const second = f.leases.claim({ ...actionB, claimRequestID: "new-claim" }); assert(second);
  assert.notEqual(second.attemptID, first.attemptID);
  assert.equal(second.attemptNumber, 2);
  assert(second.epoch > first.epoch);
  assert.throws(() => f.leases.assert(first));
});

test("T07 an empty claim receipt remains empty after the owner releases", t => {
  const f = fixture(); t.after(() => f.close());
  const first = f.leases.claim(actionA); assert(first);
  assert.equal(f.leases.claim(actionB), null);
  f.leases.release({ ...first, releaseRequestID: "release-a" });
  assert.equal(f.leases.claim(actionB), null);
  const next = f.leases.claim({ ...actionB, claimRequestID: "claim-b-new" }); assert(next);
  assert.notEqual(next.attemptID, first.attemptID);
});

test("T07 Run and Action leases are independent and stale transaction guard rolls back business writes", t => {
  const f = fixture(); t.after(() => f.close());
  const run = f.leases.claim(runA); assert(run);
  const old = f.leases.claim(actionA); assert(old);
  assert.equal(run.attemptID, null);
  f.clock.advance(100);
  f.leases.release({ ...old, releaseRequestID: "release-old" });
  const replacement = f.leases.claim(actionB); assert(replacement);
  const update = write("UPDATE actions SET revision=revision+1 WHERE id=?", ["action-1"]);
  assert.throws(() => f.store.commit({ ...batch("stale-action-write", [...f.leases.guard(old), update]), validBefore: old.expiresAt }));
  assert.equal(f.store.query("SELECT revision FROM actions WHERE id=?", ["action-1"])[0]!.revision, 0);
  f.store.commit({ ...batch("current-action-write", [...f.leases.guard(replacement), update]), validBefore: replacement.expiresAt });
  assert.equal(f.store.query("SELECT revision FROM actions WHERE id=?", ["action-1"])[0]!.revision, 1);
  assert.equal(f.store.getCommit("stale-action-write"), null);
});

test("T07 revoked incarnation cannot assert, renew, release, or commit under its old grant", t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.leases.claim(actionA); assert(grant);
  f.store.commit(batch("revoke-node", [write("UPDATE node_sessions SET state=? WHERE incarnation=?", ["offline", "inc-a"])]));
  assert.throws(() => f.leases.assert(grant));
  assert.throws(() => f.leases.renew({ ...grant, renewRequestID: "renew" }));
  assert.throws(() => f.leases.release({ ...grant, releaseRequestID: "release" }));
  assert.throws(() => f.store.commit({ ...batch("revoked-write", [...f.leases.guard(grant), write("UPDATE actions SET revision=revision+1 WHERE id=?", ["action-1"])]), validBefore: grant.expiresAt }));
  assert.equal(f.store.query("SELECT revision FROM actions WHERE id=?", ["action-1"])[0]!.revision, 0);
});

test("T07 renewal requires the exact owner and extends only the confirmed grant", t => {
  const f = fixture(); t.after(() => f.close());
  const grant = f.leases.claim(actionA); assert(grant);
  f.clock.advance(200);
  assert.throws(() => f.leases.renew({ ...grant, nodeID: "node-b", incarnation: "inc-b", renewRequestID: "forged" }));
  const renewed = f.leases.renew({ ...grant, renewRequestID: "renew-a" });
  assert.equal(renewed.epoch, grant.epoch);
  assert.equal(renewed.attemptID, grant.attemptID);
  assert(renewed.expiresAt > grant.expiresAt);
  assert.deepEqual(f.leases.claim(actionA), grant);
  f.clock.advance(300);
  f.leases.assert(renewed);
  assert.throws(() => f.leases.claim(actionA));
  assert.equal(f.leases.claim(actionB), null);
});

test("T07 negative control: bypassing the actual transaction guard makes the stale-owner assertion fail", t => {
  const f = fixture(); t.after(() => f.close());
  const old = f.leases.claim(actionA); assert(old);
  f.leases.release({ ...old, releaseRequestID: "release-before-control" });
  const current = f.leases.claim(actionB); assert(current);
  // The original lease is still within its original deadline; only authority changed.
  const verifyStaleOwnerCannotWrite = () => {
    assert.throws(() => f.store.commit({ ...batch("negative-control", [
      ...f.leases.guard(old), write("UPDATE actions SET revision=revision+1 WHERE id=?", ["action-1"]),
    ]), validBefore: old.expiresAt }));
    assert.equal(f.store.query("SELECT revision FROM actions WHERE id=?", ["action-1"])[0]!.revision, 0);
  };
  verifyStaleOwnerCannotWrite();
  // Isolated test-only mutation bypasses the real guard; the same oracle must fail.
  t.mock.method(f.leases, "guard", () => []);
  assert.throws(verifyStaleOwnerCannotWrite, error => {
    t.diagnostic(JSON.stringify({ negativeControl: "authority-guard", baseline: "stale commit rejected", mutant: "stale commit accepted", detected: true,
      assertion: (error as Error).message, oldAttemptID: old.attemptID, currentAttemptID: current.attemptID }));
    return error instanceof assert.AssertionError;
  });
  assert.equal(f.store.query("SELECT revision FROM actions WHERE id=?", ["action-1"])[0]!.revision, 1);
});

test("T07 v10 upgrade derives terminal state from an already completed Run", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t07-upgrade-"));
  const path = join(directory, "db.sqlite");
  const old = new DatabaseSync(path);
  migrate(old, 10);
  old.prepare("INSERT INTO runs(id,principal_id,snapshot_json) VALUES(?,?,?)").run("completed", "alice", JSON.stringify({ lifecycle: "completed", outcome: { kind: "succeeded", value: "old" }, cancelRequested: false }));
  old.prepare("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)").run("inc-a", "node-a", "worker-a", "online", 10000, 1000, "{}");
  old.close();
  const clock = new ManualClock(1000), store = new SQLiteStore(path, { clock });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.equal(store.query("SELECT business_terminal FROM runs WHERE id=?", ["completed"])[0]!.business_terminal, 1);
  const leases = new BusinessLeaseService(store, { clock, ttlMs: 500 });
  const claim = { ...runA, subjectID: "completed", claimRequestID: "completed-claim" };
  try { assert.equal(leases.claim(claim), null); } catch (error) {
    assert.equal((error as { info?: { code?: string } }).info?.code, "REVISION_CONFLICT");
  }
  assert.equal(store.query("SELECT * FROM business_leases WHERE subject_id=?", ["completed"]).length, 0);
});

test("T07 formal completion atomically marks the Run terminal for business claims", { timeout: 15000 }, async t => {
  const f = await nodesFixture(t);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "terminal-lease-check", agent: agentRef, input: "echo", config: null });
  await eventually(() => f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["core.complete", receipt.runID])[0], "formal completion");
  const row = f.observer.query("SELECT business_terminal,snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!;
  assert.equal(JSON.parse(row.snapshot_json as string).lifecycle, "completed");
  assert.equal(row.business_terminal, 1);
  const session = f.observer.query("SELECT incarnation FROM node_sessions WHERE node_id=? AND state=?", ["node-a", "online"])[0]!;
  const store = new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number, clock: f.clock });
  try {
    const leases = new BusinessLeaseService(store, { clock: f.clock, ttlMs: 100 });
    const before = store.query("SELECT * FROM business_leases WHERE subject_id=?", [receipt.runID]);
    const attempts = store.query("SELECT * FROM business_attempts");
    const claim = { kind: "run" as const, subjectID: receipt.runID, nodeID: "node-a", incarnation: session.incarnation as string, workerPrincipalID: "worker", claimRequestID: "terminal-claim" };
    try { assert.equal(leases.claim(claim), null); } catch (error) {
      assert.equal((error as { info?: { code?: string } }).info?.code, "REVISION_CONFLICT");
    }
    assert.deepEqual(store.query("SELECT * FROM business_leases WHERE subject_id=?", [receipt.runID]), before);
    assert.deepEqual(store.query("SELECT * FROM business_attempts"), attempts);
  } finally { store.close(); }
});

for (const operation of ["claim", "renew"] as const) {
  test(`T07 concurrent identical ${operation} requests return the persisted receipt to both callers`, { timeout: 15000 }, async t => {
    const f = fixture();
    let request: unknown = actionA;
    if (operation === "renew") {
      const grant = f.leases.claim(actionA); assert(grant);
      f.clock.advance(200);
      request = { ...grant, renewRequestID: "same-renew" };
    }
    const barrier = join(f.directory, "contenders");
    const workers = [0, 1].map(() => fork(fileURLToPath(new URL("./fixtures/t07-lease-worker.ts", import.meta.url)), [], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] }));
    const exits = workers.map(worker => new Promise<void>(resolve => worker.once("exit", () => resolve())));
    t.after(async () => { for (const worker of workers) if (worker.exitCode === null) worker.kill(); await Promise.all(exits); f.close(); });
    const results = workers.map(worker => new Promise<{ result?: unknown; error?: unknown }>((resolve, reject) => {
      worker.on("error", reject);
      worker.on("message", (message: { ready?: boolean; result?: unknown; error?: unknown }) => {
        if (message.ready) worker.send("go");
        else resolve(message);
      });
      worker.send({ path: join(f.directory, "db.sqlite"), barrier, coordinatorEpoch: f.store.coordinatorEpoch, now: f.clock.now(), request, operation });
    }));
    await eventually(() => readdirSync(f.directory).filter(name => /^contenders\.\d+$/.test(name)).length === 2, "both callers before transaction");
    writeFileSync(`${barrier}.release`, "go");
    const [first, second] = await Promise.all(results);
    await Promise.all(exits);
    assert.equal(first!.error, undefined); assert.equal(second!.error, undefined);
    assert.deepEqual(first!.result, second!.result);
    const receipts = f.store.query("SELECT result_json FROM history WHERE type=?", [`lease.${operation}`]);
    assert.equal(receipts.length, 1);
    assert.deepEqual(JSON.parse(receipts[0]!.result_json as string), first!.result);
    const attempts = f.store.query("SELECT id,number FROM business_attempts WHERE action_id=?", ["action-1"]);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]!.id, (first!.result as { attemptID: string }).attemptID);
  });
}


test("release accepts an unexpired prior renewal grant only for the same owner epoch", t => {
  const f = fixture(); t.after(() => f.close());
  const original = f.leases.claim(actionA); assert(original);
  f.clock.advance(100);
  const renewed = f.leases.renew({ ...original, renewRequestID: "renew-before-release" });
  assert(renewed.expiresAt > original.expiresAt);
  f.leases.release({ ...original, releaseRequestID: "release-prior-confirmed" });
  f.leases.release({ ...original, releaseRequestID: "release-prior-confirmed" });
  const replacement = f.leases.claim(actionB); assert(replacement);
  assert(replacement.epoch > original.epoch);
  assert.throws(() => f.leases.release({ ...original, releaseRequestID: "stale-after-takeover" }));
  f.leases.assert(replacement);
});
