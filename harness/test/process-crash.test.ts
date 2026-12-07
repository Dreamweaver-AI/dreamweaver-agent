import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { HarnessError } from "../src/contract/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { atomicWrites, batch, seed, snapshot, write } from "./fixtures/storage.js";

type Message = { phase: string; pid: number; operationID?: string; accepted?: boolean; code?: string; coordinatorEpoch?: number };
function start(path: string, phase: string, operationID: string, coordinatorEpoch?: number) {
  const args = [path, phase, operationID];
  if (coordinatorEpoch !== undefined) args.push(String(coordinatorEpoch));
  const child = fork(fileURLToPath(new URL("./fixtures/storage-worker.ts", import.meta.url)), args, {
    execArgv: ["--import", "tsx"], windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const messages: Message[] = [];
  let error = "";
  child.stderr!.on("data", data => { error = `${error}${data}`.slice(-8192); });
  const waiters: { phase: string; resolve(value: Message): void; reject(error: Error): void }[] = [];
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", line => {
    const message = JSON.parse(line) as Message;
    messages.push(message);
    for (const waiter of waiters.filter(item => item.phase === message.phase)) waiter.resolve(message);
  });
  const closed = once(child, "close");
  child.on("exit", () => {
    for (const waiter of waiters) if (!messages.some(message => message.phase === waiter.phase)) waiter.reject(new Error(`Worker exited before ${waiter.phase}: ${error}`));
  });
  return {
    child, closed,
    wait(phase: string): Promise<Message> {
      const existing = messages.find(message => message.phase === phase);
      return existing ? Promise.resolve(existing) : new Promise((resolve, reject) => waiters.push({ phase, resolve, reject }));
    },
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    },
  };
}

for (const phase of ["before", "after"] as const) {
  test(`real process kill ${phase} COMMIT recovers a complete atomic set and original evidence`, { timeout: 15_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "harness-process-"));
    const path = join(dir, "coordinator.sqlite");
    const initial = new SQLiteStore(path);
    seed(initial);
    initial.commit(batch("prepare-before-crash", [
      write("INSERT INTO frame_candidates VALUES (?, ?, ?)", ["frame-1", { json: { kind: "complete" } }, 1000]),
      write("INSERT INTO prepare_rounds VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", ["round-1", "frame", "frame-1", "alice", "output", 1, 100, 1000, 1100, "pending"]),
      write("INSERT INTO validation_jobs(id,round_id,payload_json,state,assignment_id,assignment_epoch,node_incarnation,assignment_deadline_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ["job-1", "round-1", { json: { frame: "frame-1" } }, "assigned", "assignment-1", 1, "node-before-crash", 1040]),
    ]));
    const domainID = initial.domainID;
    const before = snapshot(initial);
    initial.close();
    const operationID = `process-${phase}`;
    const worker = start(path, phase, operationID);
    t.after(async () => { await worker.kill(); rmSync(dir, { recursive: true, force: true }); });
    const boundary = await worker.wait(phase);
    assert.notEqual(boundary.pid, process.pid);
    assert.equal(boundary.operationID, operationID);
    await worker.kill();
    const reopened = new SQLiteStore(path);
    try {
      assert.equal(reopened.domainID, domainID);
      assert.equal(reopened.query("SELECT deadline_at FROM prepare_rounds")[0].deadline_at, 1100);
      assert.equal(reopened.query("SELECT assignment_epoch FROM validation_jobs")[0].assignment_epoch, 1);
      assert.equal(reopened.query("SELECT * FROM frame_candidates").length, 1);
      if (phase === "before") {
        assert.deepEqual(snapshot(reopened), before);
        assert.equal(reopened.getCommit(operationID), null);
      } else {
        const proof = reopened.getCommit(operationID);
        assert.equal(proof?.operationID, operationID);
        assert.equal(reopened.query("SELECT revision,frame_count FROM runs")[0].revision, 1);
        assert.equal(reopened.query("SELECT * FROM facts").length, 1);
        assert.equal(reopened.query("SELECT * FROM frame_facts").length, 1);
        assert.equal(reopened.query("SELECT state FROM frames")[0].state, "committed");
        assert.equal(reopened.query("SELECT * FROM work_items").length, 1);
        assert.deepEqual(reopened.commit(batch(operationID, atomicWrites())), proof);
        assert.equal(reopened.query("SELECT * FROM history WHERE operation_id=?", [operationID]).length, 1);
      }
      t.diagnostic(JSON.stringify({ killedPID: boundary.pid, recoveryPID: process.pid, operationID, phase, roundID: "round-1", deadlineAt: 1100, evidence: reopened.getCommit(operationID) }));
    } finally { reopened.close(); }
  });
}

test("two independent processes sharing one coordinator race revision/epoch; only one CAS and proof win", { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-cas-process-"));
  const path = join(dir, "coordinator.sqlite");
  const initial = new SQLiteStore(path);
  seed(initial);
  const coordinatorEpoch = initial.coordinatorEpoch;
  initial.close();
  const workers = [start(path, "cas", "cas-a", coordinatorEpoch), start(path, "cas", "cas-b", coordinatorEpoch)];
  t.after(async () => { await Promise.all(workers.map(worker => worker.kill())); rmSync(dir, { recursive: true, force: true }); });
  const ready = await Promise.all(workers.map(worker => worker.wait("ready")));
  ready.forEach(message => assert.equal(message.coordinatorEpoch, coordinatorEpoch));
  workers.forEach(worker => worker.child.send("go"));
  const results = await Promise.all(workers.map(worker => worker.wait("result")));
  await Promise.all(workers.map(worker => worker.closed));
  assert.equal(results.filter(result => result.accepted).length, 1);
  assert.equal(results.find(result => !result.accepted)?.code, "REVISION_CONFLICT");
  const reopened = new SQLiteStore(path);
  try {
    assert.equal(reopened.query("SELECT revision FROM runs")[0].revision, 1);
    assert.equal(reopened.query("SELECT * FROM history WHERE operation_id IN ('cas-a','cas-b')").length, 1);
    t.diagnostic(JSON.stringify({ results, revision: 1 }));
  } finally { reopened.close(); }
});

test("a real coordinator process takeover fences an old live connection before its write", { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-takeover-process-"));
  const path = join(dir, "coordinator.sqlite");
  const old = new SQLiteStore(path);
  seed(old);
  const oldEpoch = old.coordinatorEpoch;
  const worker = start(path, "takeover", "takeover-winner");
  t.after(async () => {
    await worker.kill();
    old.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ready = await worker.wait("ready");
  assert.notEqual(ready.pid, process.pid);
  assert.ok(ready.coordinatorEpoch !== undefined && ready.coordinatorEpoch > oldEpoch);
  assert.throws(() => old.commit(batch("old-coordinator", [
    write("UPDATE runs SET revision=revision+1 WHERE id=? AND revision=?", ["run-1", 0]),
  ])), error => error instanceof HarnessError && error.info.code === "REVISION_CONFLICT"
    && error.info.disposition === "rejected" && error.info.details !== null
    && typeof error.info.details === "object" && "coordinatorEpoch" in error.info.details
    && error.info.details.coordinatorEpoch === oldEpoch);
  worker.child.send("go");
  const result = await worker.wait("result");
  await worker.closed;
  assert.equal(result.accepted, true);
  const reopened = new SQLiteStore(path);
  try {
    assert.equal(reopened.getCommit("old-coordinator"), null);
    assert.equal(reopened.getCommit("takeover-winner")?.operationID, "takeover-winner");
    assert.equal(reopened.query("SELECT revision,epoch FROM runs")[0].revision, 1);
    assert.equal(reopened.query("SELECT revision,epoch FROM runs")[0].epoch, 1);
    t.diagnostic(JSON.stringify({ oldPID: process.pid, takeoverPID: ready.pid, oldEpoch, takeoverEpoch: ready.coordinatorEpoch, result }));
  } finally { reopened.close(); }
});
