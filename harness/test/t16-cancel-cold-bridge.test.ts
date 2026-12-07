import { readRunSnapshot } from "../src/persistence/index.js";
import assert from "node:assert/strict";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { restoreRunCore } from "../../core/src/run-core.js";
import { startCoordinator } from "../src/bootstrap.js";
import { harnessError } from "../src/contract/index.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { migrate } from "../src/persistence/migrations.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

function childReady(child: ChildProcess): Promise<{ pid: number; runID: string }> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { child.off("message", onMessage); child.off("exit", onExit); child.off("error", onError); };
    const onMessage = (message: unknown) => { cleanup(); resolve(message as { pid: number; runID: string }); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => { cleanup(); reject(new Error(`Coordinator fixture exited before readiness (code=${code}, signal=${signal})`)); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    child.once("message", onMessage); child.once("exit", onExit); child.once("error", onError);
  });
}

test("T16 coordinator fixture exit before readiness fails promptly", { timeout: 5_000 }, async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(23)"], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  await assert.rejects(childReady(child), /exited before readiness \(code=23/);
});

test("T16 upgrades existing job identities and permits only forward current-epoch transfer", t => {
  const dir = mkdtempSync(join(tmpdir(), "t16-migration-"));
  const db = new DatabaseSync(join(dir, "db.sqlite"), { enableForeignKeyConstraints: true });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  migrate(db, 19);
  const originalMigrations = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
  db.prepare("INSERT INTO runs(id,principal_id,snapshot_json) VALUES(?,?,?)").run("run", "alice", "{}");
  db.prepare("INSERT INTO frames(id,run_id,number,input_json,state) VALUES(?,?,?,?,?)").run("frame", "run", 1, "{}", "open");
  db.prepare("INSERT INTO driver_jobs(id,run_id,agent_id,agent_version,coordinator_epoch,principal_id,input_json,state) VALUES(?,?,?,?,?,?,?,?)").run("frame", "run", "agent", "1", 1, "alice", "{}", "pending");
  db.prepare("INSERT INTO finalize_jobs(id,run_id,agent_id,agent_version,coordinator_epoch,principal_id,input_json,state) VALUES(?,?,?,?,?,?,?,?)").run("frame", "run", "agent", "1", 1, "alice", "{}", "pending");
  migrate(db);
  assert.deepEqual(db.prepare("SELECT * FROM schema_migrations WHERE version<=19 ORDER BY version").all(), originalMigrations);
  db.prepare("UPDATE domain SET coordinator_epoch=? WHERE singleton=1").run(2);
  assert.throws(() => db.prepare("UPDATE driver_jobs SET coordinator_epoch=1 WHERE id='frame'").run());
  assert.throws(() => db.prepare("UPDATE driver_jobs SET coordinator_epoch=3 WHERE id='frame'").run());
  db.prepare("UPDATE driver_jobs SET coordinator_epoch=2 WHERE id='frame'").run();
  assert.throws(() => db.prepare("UPDATE finalize_jobs SET coordinator_epoch=3 WHERE id='frame'").run());
  db.prepare("UPDATE finalize_jobs SET coordinator_epoch=2 WHERE id='frame'").run();
  assert.throws(() => db.prepare("UPDATE finalize_jobs SET input_json='null' WHERE id='frame'").run());
  assert.throws(() => db.prepare("UPDATE driver_jobs SET input_json='null' WHERE id='frame'").run());
  assert.equal(db.prepare("SELECT coordinator_epoch FROM driver_jobs WHERE id='frame'").get()!.coordinator_epoch, 2);
});

test("T16 cancellation can suspend a proven active frame after coordinator restart", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  let release!: () => void, drivers = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() {
    drivers++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" };
  } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "cold-cancel", agent: agentRef, input: null, config: null });
    await eventually(() => drivers === 1, "active Driver");
    const before = f.observer.query("SELECT * FROM runs WHERE id=?", [receipt.runID])[0]!;
    const active = JSON.parse(before.core_json as string);
    assert.equal(active.state, "started"); assert.throws(() => restoreRunCore(active));
    const frame = f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [receipt.runID])[0]!;
    const oldEpoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch;
    await f.restart();
    const newClient = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    await newClient.client.requestCancel({ requestKey: "cancel-cold", runID: receipt.runID, reason: "stop" });
    const completed = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome ? run : false; }, "cold cancellation completion");
    assert.deepEqual(completed.outcome, { kind: "cancelled", reason: "stop" });
    assert.equal(completed.frameCount, 1); assert.equal(drivers, 1);
    assert.deepEqual(f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [receipt.runID])[0], frame);
    const bridge = f.observer.query("SELECT request_json,data_json FROM history WHERE subject_id=? AND type='core.recovery_suspend'", [receipt.runID]);
    assert.equal(bridge.length, 1);
    const request = JSON.parse(bridge[0]!.request_json as string);
    assert.deepEqual(request.proposal.before, active); assert.equal(request.proposal.after.state, "suspended");
    assert.equal(request.proposal.after.executionToken, null); assert.equal(request.frameID, frame.id); assert.equal(request.oldCoordinatorEpoch, oldEpoch);
    assert.equal(f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, Number(oldEpoch) + 1);
    release();
  } finally { release(); }
});

test("T16 cancellation cold bridge after real coordinator process termination", { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "t16-coordinator-kill-"));
  const databasePath = join(dir, "coordinator.sqlite");
  const child = fork(fileURLToPath(new URL("./fixtures/t16-coordinator-worker.ts", import.meta.url)), [databasePath],
    { windowsHide: true, execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const stopped = once(child, "exit"); child.kill(); await stopped; } rmSync(dir, { recursive: true, force: true }); });
  const started = await childReady(child);
  assert.notEqual(started.pid, process.pid);
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const before = observer.query("SELECT core_json,snapshot_json FROM runs WHERE id=?", [started.runID])[0]!;
  const old = JSON.parse(before.core_json as string);
  assert.equal(old.state, "started"); assert.throws(() => restoreRunCore(old));
  const frame = observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [started.runID])[0]!;
  const exited = once(child, "exit"); child.kill(); await exited;
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel");
  const restarted = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), node: { sessionTTLms: 10_000, assignmentTTLms: 2_000, heartbeatMs: 100, pollMs: 1 } });
  const client = await connectHarness({ endpoint: restarted.endpoint, tokenProvider: () => "alice-token" });
  try {
    await client.client.requestCancel({ requestKey: "process-cancel", runID: started.runID, reason: "stop" });
    const run = await eventually(() => { const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [started.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "cancel after process termination");
    assert.deepEqual(run.outcome, { kind: "cancelled", reason: "stop" }); assert.equal(run.frameCount, 1);
    assert.deepEqual(observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [started.runID])[0], frame);
    const bridge = observer.query("SELECT request_json FROM history WHERE subject_id=? AND type='core.recovery_suspend'", [started.runID]);
    assert.equal(bridge.length, 1);
    const request = JSON.parse(bridge[0]!.request_json as string);
    assert.deepEqual(request.proposal.before, old); assert.equal(request.proposal.after.executionToken, null);
    t.diagnostic(`process termination: old PID ${started.pid}, recovery PID ${process.pid}, run ${started.runID}, frame ${frame.id}, source operation ${request.sourceOperationID}, bridge operation ${request.proposal.operationID}`);
  } finally { await client.close(); await restarted.close(); observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("T16 recovers a Driver's original frame after coordinator process termination", { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "t16-driver-kill-"));
  const databasePath = join(dir, "coordinator.sqlite");
  const child = fork(fileURLToPath(new URL("./fixtures/t16-coordinator-worker.ts", import.meta.url)), [databasePath],
    { windowsHide: true, execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const stopped = once(child, "exit"); child.kill(); await stopped; } rmSync(dir, { recursive: true, force: true }); });
  const started = await childReady(child);
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const frame = observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [started.runID])[0]!;
  const oldLease = observer.query("SELECT epoch FROM business_leases WHERE kind='run' AND subject_id=?", [started.runID])[0]!;
  const exit = once(child, "exit"); child.kill(); await exit;
  let restarted = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()), node: { sessionTTLms: 10_000, assignmentTTLms: 2_000, heartbeatMs: 100, pollMs: 1 } });
  await eventually(() => observer.query("SELECT id FROM history WHERE subject_id=? AND type='core.recovery_resume'", [started.runID]).length === 1, "first cold recovery");
  await restarted.close();
  restarted = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()), node: { sessionTTLms: 10_000, assignmentTTLms: 2_000, heartbeatMs: 100, pollMs: 1 } });
  const worker = await connectHarness({ endpoint: restarted.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: restarted.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const inputs: unknown[] = [];
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    inputs.push(input); return { kind: "complete", outcome: { kind: "succeeded", value: "recovered" }, remainingActions: "cancel" };
  } });
  try {
    await node.start();
    const completed = await eventually(() => { const row = observer.query("SELECT snapshot_json FROM runs WHERE id=?", [started.runID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome ? run : false; }, "original Driver frame completes after process termination");
    assert.deepEqual(completed.outcome, { kind: "succeeded", value: "recovered" }); assert.equal(completed.frameCount, 1);
    assert.deepEqual(observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [started.runID]), [frame]);
    assert.equal(inputs.length, 1); assert.deepEqual(inputs[0], JSON.parse(frame.input_json as string));
    assert.ok(Number(observer.query("SELECT epoch FROM business_leases WHERE kind='run' AND subject_id=?", [started.runID])[0]!.epoch) > Number(oldLease.epoch));
    assert.equal(observer.query("SELECT id FROM history WHERE subject_id=? AND type='core.recovery_suspend'", [started.runID]).length, 2);
    assert.equal(observer.query("SELECT id FROM history WHERE subject_id=? AND type='core.recovery_resume'", [started.runID]).length, 2);
    t.diagnostic(`Driver process termination: old PID ${started.pid}, recovery PID ${process.pid}, run ${started.runID}, original frame ${frame.id}`);
  } finally { await client.close(); await worker.close(); await restarted.close(); observer.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const output of ["saved", "x".repeat(96_000)]) test(`T16 retains an accepted Driver report across coordinator recovery / ${output.length > 16_384 ? "chunks" : "inline"}`, { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  let blockCandidate = true, blocked = 0, oldCalls = 0, newCalls = 0;
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (blockCandidate && batch.kind === "run.candidate") { blocked++; throw harnessError("REVISION_CONFLICT", "injected candidate boundary"); }
    return commit.call(this, batch);
  });
  const oldWorker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const oldNode = oldWorker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  oldNode.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    oldCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: output }, remainingActions: "cancel" };
  } });
  try {
    await oldNode.start();
    const receipt = await client.client.submit({ requestKey: "accepted-report", agent: agentRef, input: null, config: null });
    const prior = await eventually(() => { const row = f.observer.query("SELECT * FROM driver_jobs WHERE run_id=? AND state='accepted'", [receipt.runID])[0]; return row && blocked > 0 ? row : false; }, "Driver report persisted before candidate");
    const frame = f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [receipt.runID])[0]!;
    assert.equal(oldCalls, 1);
    await f.restart(); blockCandidate = false;
    const newWorker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const node = newWorker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
      newCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: "unexpected" }, remainingActions: "cancel" };
    } });
    await node.start();
    const finished = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; const run = row && readRunSnapshot(f.observer, row.snapshot_json); return run?.outcome ? run : false; }, "accepted report completes after recovery");
    assert.deepEqual(finished.outcome, { kind: "succeeded", value: output });
    assert.equal(newCalls, 0); assert.equal(finished.frameCount, 1);
    assert.deepEqual(f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=?", [receipt.runID])[0], frame);
    const after = f.observer.query("SELECT report_json,assignment_id FROM driver_jobs WHERE id=?", [frame.id as string])[0]!;
    assert.equal(after.report_json, prior.report_json); assert.equal(after.assignment_id, prior.assignment_id);
  } finally { blockCandidate = false; }
});

test("T16 retains the prepared decision and finalization job across coordinator recovery", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  let hold = true, held = 0, oldCalls = 0, newCalls = 0;
  const commit = SQLiteStore.prototype.commit;
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (hold && batch.kind === "validation.claimed" && batch.writes.some(write => write.sql.startsWith("UPDATE finalize_jobs SET state="))) {
      held++; throw harnessError("REVISION_CONFLICT", "injected finalization claim boundary");
    }
    return commit.call(this, batch);
  });
  const oldWorker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const oldNode = oldWorker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  oldNode.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    oldCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: "prepared" }, remainingActions: "cancel" };
  } });
  try {
    await oldNode.start();
    const receipt = await client.client.submit({ requestKey: "prepared-candidate", agent: agentRef, input: null, config: null });
    const prior = await eventually(() => { const row = f.observer.query("SELECT * FROM finalize_jobs WHERE run_id=?", [receipt.runID])[0]; return row && held > 0 ? row : false; }, "prepared finalization before claim");
    const candidate = f.observer.query("SELECT decision_json FROM frame_candidates WHERE frame_id=?", [prior.id as string])[0]!;
    const round = f.observer.query("SELECT id,number,deadline_at FROM prepare_rounds WHERE owner_kind='frame' AND owner_id=?", [prior.id as string])[0]!;
    await f.restart(); hold = false;
    const newWorker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const node = newWorker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
      newCalls++; return { kind: "complete", outcome: { kind: "succeeded", value: "unexpected" }, remainingActions: "cancel" };
    } });
    await node.start();
    const finished = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome ? run : false; }, "prepared decision completes after recovery");
    assert.deepEqual(finished.outcome, { kind: "succeeded", value: "prepared" });
    assert.equal(oldCalls, 1); assert.equal(newCalls, 0); assert.equal(finished.frameCount, 1);
    assert.deepEqual(f.observer.query("SELECT decision_json FROM frame_candidates WHERE frame_id=?", [prior.id as string])[0], candidate);
    assert.deepEqual(f.observer.query("SELECT id,number,deadline_at FROM prepare_rounds WHERE owner_kind='frame' AND owner_id=?", [prior.id as string])[0], round);
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM frames WHERE run_id=?", [receipt.runID])[0]!.n, 1);
  } finally { hold = false; }
});

test("T16 missing authoritative active-transition evidence keeps the cold Run isolated", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  let release!: () => void, drivers = 0, checked = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance() {
    drivers++; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" };
  } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "missing-proof", agent: agentRef, input: null, config: null });
    await eventually(() => drivers === 1, "active Driver");
    await f.restart();
    const query = SQLiteStore.prototype.query;
    t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, sql: string, params: Parameters<SQLiteStore["query"]>[1] = []) {
      if (sql.startsWith("SELECT * FROM history WHERE subject_id=? AND type IN ('core.start'")) { checked++; return []; }
      return query.call(this, sql, params);
    });
    const newClient = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    await newClient.client.requestCancel({ requestKey: "missing-proof-cancel", runID: receipt.runID, reason: "stop" });
    await eventually(() => checked > 0, "cold bridge checks original transition evidence");
    const run = f.observer.query("SELECT snapshot_json,core_json FROM runs WHERE id=?", [receipt.runID])[0]!;
    assert.equal(JSON.parse(run.core_json as string).state, "started");
    assert.equal(JSON.parse(run.snapshot_json as string).outcome, null);
    assert.equal(f.observer.query("SELECT id FROM history WHERE subject_id=? AND type='core.recovery_suspend'", [receipt.runID]).length, 0);
  } finally { release(); }
});

test("T16 cancellation cold bridge verifies a resumed frame's wait and facts", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.requestCancel"); f.auth.replace(credentials);
  let release!: () => void, resumed = false, executes = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input) {
    executes++; return { payload: { kind: "succeeded", value: input }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "value", config: null }], wait: { all: ["effect"] } };
    resumed = true; await gate; return { kind: "complete", outcome: { kind: "succeeded", value: "late" }, remainingActions: "cancel" };
  } });
  try {
    await node.start();
    const receipt = await client.client.submit({ requestKey: "resumed-cold-cancel", agent: agentRef, input: null, config: null });
    await eventually(() => resumed, "resumed Driver");
    const original = f.observer.query("SELECT core_json FROM runs WHERE id=?", [receipt.runID])[0]!.core_json as string;
    assert.equal(JSON.parse(original).state, "resumed");
    const frames = f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=? ORDER BY number", [receipt.runID]);
    assert.equal(frames.length, 2); assert.equal(executes, 1);
    await f.restart();
    const newClient = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    await newClient.client.requestCancel({ requestKey: "resumed-cancel", runID: receipt.runID, reason: "stop" });
    const run = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.outcome ? view : false; }, "resumed cancellation completes");
    assert.deepEqual(run.outcome, { kind: "cancelled", reason: "stop" }); assert.equal(run.frameCount, 2);
    assert.deepEqual(f.observer.query("SELECT id,number,input_json FROM frames WHERE run_id=? ORDER BY number", [receipt.runID]), frames);
    assert.equal(executes, 1);
    const proof = f.observer.query("SELECT request_json FROM history WHERE subject_id=? AND type='core.recovery_suspend'", [receipt.runID])[0]!;
    assert.deepEqual(JSON.parse(proof.request_json as string).proposal.before, JSON.parse(original));
  } finally { release(); }
});
