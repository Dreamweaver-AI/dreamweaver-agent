import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type ActionView, type RunView } from "../src/contract/index.js";
import { ActionService } from "../src/execution/action.js";
import { BusinessLeaseService } from "../src/execution/lease.js";
import { createQueryAccess } from "../src/execution/queries.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { ManualClock } from "./fixtures/control.js";
import { batch, write } from "./fixtures/storage.js";

test("T14 ancestor barrier fences real grandchild lease, checkpoint and dispatch before propagation", { timeout: 10000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t14-ancestor-gates-")), clock = new ManualClock(1000);
  const store = new SQLiteStore(join(directory, "harness.sqlite"), { clock });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const limits = { maxDepth: 3, maxActions: 4, maxFrames: 4, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null };
  const run = (id: string, parentActionID: string | null): RunView => ({ id, rootID: "root", parentActionID, revision: 0, agent: { id: "agent", version: "1" }, input: null, config: null,
    lifecycle: "suspended", continuation: { entry: "next", state: null }, wait: null, outcome: null, cancelRequested: false, cancellation: null, blocked: null,
    limits, rootActionCount: 3, frameCount: 1, createdAt: 1000, updatedAt: 1000, completedAt: null });
  const action = (id: string, runID: string, kind: "agent" | "capacity", remoteRunID: string | null): ActionView => {
    const original = { key: id, kind, target: { id: kind === "agent" ? "agent" : "echo", version: "1" }, input: null, config: null };
    return { id, runID, revision: 0, original, request: { ...original, policies: [] }, status: "accepted", latestAttempt: null, executionCount: 0,
      checkpoint: { revision: 0, value: null }, outcome: null, outcomeObservationID: null, cancelRequested: false, cancellation: null, blocked: null,
      recheckRequested: false, remoteRunID, latestObservation: null, createdAt: 1000, updatedAt: 1000, settledAt: null };
  };
  const runs = [run("root", null), run("child", "parent"), run("grand", "nested")];
  const actions = [action("parent", "root", "agent", "child"), action("nested", "child", "agent", "grand"), action("effect", "grand", "capacity", null)];
  const insertRun = (value: RunView) => write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json,core_json) VALUES(?,?,?,?,?,?)", [value.id, "alice", 0, 1, { json: value as never }, { json: { state: "suspended" } }]);
  const insertAction = (value: ActionView) => write("INSERT INTO actions(id,run_id,action_key,revision,epoch,request_json,outcome_json,snapshot_json) VALUES(?,?,?,?,?,?,?,?)", [value.id, value.runID, value.request.key, 0, 0, { json: value.request as never }, null, { json: value as never }]);
  store.commit(batch("three-runs", [insertRun(runs[0]!), insertAction(actions[0]!), insertRun(runs[1]!), insertAction(actions[1]!), insertRun(runs[2]!), insertAction(actions[2]!),
    write("INSERT INTO work_items(id,kind,subject_id,stage,revision,available_at,payload_json,result_json) VALUES(?,?,?,?,?,?,?,?)", ["effect-work", "action", "effect", "accepted", 0, 1000, { json: null }, null]),
    write("INSERT INTO node_sessions(incarnation,node_id,principal_id,state,expires_at,registered_at,configuration_json) VALUES(?,?,?,?,?,?,?)", ["inc-a", "node-a", "worker", "online", 10000, 1000, { json: {} }]) ]));
  const leases = new BusinessLeaseService(store, { clock, ttlMs: 500 }), service = new ActionService(store, { clock, maxValueBytes: 10000, maxPayloadBytes: 100000, canDispatchRun: () => true });
  const grant = leases.claim({ kind: "action", subjectID: "effect", nodeID: "node-a", workerPrincipalID: "worker", incarnation: "inc-a", claimRequestID: "claim-before-cancel" }); assert(grant);
  const prepared = service.prepareClaim(grant); store.commit({ ...batch("claim-action", prepared.writes), events: prepared.events });
  store.commit(batch("ancestor-barrier", [write("INSERT INTO cancellation_barriers(id,scope,run_id,action_id,cancellation_json) VALUES(?,?,?,?,?)", ["root-cancel", "run", "root", null, { json: { source: "client", reason: "stop", requestedAt: 1000 } }])]));
  const raw = JSON.parse(store.query("SELECT snapshot_json FROM runs WHERE id='grand'")[0]!.snapshot_json as string);
  const rawAction = JSON.parse(store.query("SELECT snapshot_json FROM actions WHERE id='effect'")[0]!.snapshot_json as string);
  assert.equal(raw.cancelRequested, false); assert.equal(rawAction.cancelRequested, false);
  const queries = createQueryAccess(store), principal = { principalID: "alice", roles: ["client" as const], operations: ["client.getAction" as const], definitions: [{ kind: "agent" as const, id: "agent" }, { kind: "capacity" as const, id: "echo" }] };
  assert.deepEqual(queries.authorizeRun("grand", principal).cancellation, { source: "parent", reason: "stop", requestedAt: 1000 });
  assert.deepEqual(queries.authorizeAction("effect", principal).cancellation, { source: "parent", reason: "stop", requestedAt: 1000 });
  const fenced = (error: unknown) => (error as { info?: { code?: string } }).info?.code === "EXECUTION_FENCED";
  assert.throws(() => leases.renew({ ...grant, renewRequestID: "renew-after-ancestor" }), fenced);
  assert.throws(() => service.checkpoint({ grant, actionID: "effect", attemptID: grant.attemptID!, operationID: "checkpoint-after-ancestor", expectedRevision: 0, value: "forbidden" }), fenced);
  let accepted = false;
  try { service.dispatch({ grant, actionID: "effect", attemptID: grant.attemptID!, dispatchRequestID: "after-ancestor" }); accepted = true; } catch (error) { assert(fenced(error)); }
  if (accepted) await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "effect", value: "forbidden" }) });
  assert.equal(accepted, false); assert.equal(provider.records().requests.length, 0);
  assert.equal(store.query("SELECT execute_dispatched FROM action_attempt_state WHERE attempt_id=?", [grant.attemptID!])[0]!.execute_dispatched, 0);
  clock.advance(501);
  assert.throws(() => leases.claim({ kind: "action", subjectID: "effect", nodeID: "node-a", workerPrincipalID: "worker", incarnation: "inc-a", claimRequestID: "claim-after-ancestor" }), fenced);
  t.diagnostic(`ancestor gate evidence: ${JSON.stringify({ runIDs: ["root", "child", "grand"], actionID: "effect", attemptID: grant.attemptID, barrierID: "root-cancel", providerRequests: provider.records().requests.length })}`);
});
