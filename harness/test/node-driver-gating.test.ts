import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NodeService } from "../src/capacity/index.js";
import { BusinessLeaseService } from "../src/execution/lease.js";
import type { Json, NodeRPCRequest, NodeRPCMap } from "../src/contract/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";
import { agentRef, registration } from "./fixtures/node.js";

test("T06 private Driver eligibility prevents pre-confirmation, blocked and prior-epoch work", async t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-t06-driver-gate-"));
  const path = join(dir, "db.sqlite");
  let store = new SQLiteStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let eligible = false;
  let service = new NodeService(store, {}, () => {}, 262144, () => eligible, new BusinessLeaseService(store, { clock: { now: Date.now }, ttlMs: 2000 }));
  const registered = registration();
  const request = (method: string, params: unknown) => ({ protocolVersion: "harness/1", requestID: "test", binding: { domainID: store.domainID, principalID: "worker" }, method, params }) as NodeRPCRequest;
  await service.handle(request("register", registered), "worker");
  const identity = { nodeID: registered.nodeID, incarnation: registered.incarnation };
  const limits = { maxDepth: 1, maxActions: 1, maxFrames: 1, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null };
  function seed(runID: string, frameID: string) {
    const input = { frameID, run: { id: runID, rootID: runID, parentActionID: null, agent: agentRef, input: "hello", config: null, limits }, continuation: { entry: "start", state: null }, wake: { kind: "start" } } as unknown as Json;
    store.commit(batch(`fixture:${runID}`, [
      write("INSERT INTO runs (id,principal_id,snapshot_json) VALUES (?,?,?)", [runID,"alice",{json:null}]),
      write("INSERT INTO frames (id,run_id,number,input_json,state) VALUES (?,?,?,?,?)", [frameID,runID,1,{json:input},"open"]),
      write("INSERT INTO driver_jobs (id,run_id,agent_id,agent_version,coordinator_epoch,principal_id,input_json,state) VALUES (?,?,?,?,?,?,?,?)", [frameID,runID,agentRef.id,agentRef.version,store.coordinatorEpoch,"alice",{json:input},"pending"]),
      write("INSERT INTO work_items (id,kind,subject_id,stage,available_at,payload_json) VALUES (?,?,?,?,?,?)", [`work:${runID}`,"run",runID,"driver",0,{json:null}]),
    ]));
  }
  async function claim(id: string) {
    return await service.handle(request("claim", { ...identity, claimRequestID: id }), "worker") as NodeRPCMap["claim"]["result"];
  }
  seed("run-one", "frame-one");
  assert.equal((await claim("before-core-confirmation")).assignment, null);
  assert.equal(store.query("SELECT state FROM driver_jobs WHERE id=?", ["frame-one"])[0]!.state, "pending");
  eligible = true;
  const assignment = (await claim("after-core-confirmation")).assignment;
  assert(assignment && "driver" in assignment);
  const report = { ...identity, assignment, grant: assignment.lease, conclusion: { ok: true, decision: { kind: "complete" } } };
  eligible = false;
  await assert.rejects(Promise.resolve(service.handle(request("report", report), "worker")));
  assert.equal(store.query("SELECT state FROM driver_jobs WHERE id=?", ["frame-one"])[0]!.state, "assigned");
  eligible = true;
  store.commit(batch("block-work", [write("UPDATE work_items SET stage=? WHERE id=?", ["blocked","work:run-one"])]));
  await assert.rejects(Promise.resolve(service.handle(request("report", report), "worker")));
  seed("run-blocked", "frame-blocked");
  store.commit(batch("block-pending-work", [write("UPDATE work_items SET stage=? WHERE id=?", ["blocked", "work:run-blocked"])]));
  assert.equal((await claim("blocked-pending")).assignment, null);
  assert.equal(store.query("SELECT state FROM driver_jobs WHERE id=?", ["frame-blocked"])[0]!.state, "pending");
  seed("run-two", "frame-two");
  store.close();
  store = new SQLiteStore(path);
  service = new NodeService(store, {}, () => {}, 262144, () => true, new BusinessLeaseService(store, { clock: { now: Date.now }, ttlMs: 2000 }));
  assert.equal((await claim("after-coordinator-restart")).assignment, null);
  assert.equal(store.query("SELECT state FROM driver_jobs WHERE id=?", ["frame-two"])[0]!.state, "pending");
});
