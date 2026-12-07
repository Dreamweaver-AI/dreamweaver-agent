import type { ActionView, Json, PublicMethod, RunView } from "../../src/contract/index.js";
import { StaticAuthentication, type PrincipalGrant, type StaticCredential } from "../../src/message/index.js";
import { SQLiteStore } from "../../src/persistence/index.js";
import { batch, write } from "./storage.js";

export const queryOperations: PublicMethod[] = [
  "session.getInfo", "client.getRun", "client.getRunByRequestKey", "client.getAction",
  "client.getCommand", "client.getVersion", "client.listActions", "client.getHistory",
];
export const definitions: PrincipalGrant["definitions"] = [
  { kind: "agent", id: "test.agent", versions: ["1"] },
  { kind: "capacity", id: "test.echo", versions: ["1"] },
];
export function grant(principalID: string, extra: Partial<PrincipalGrant> = {}): PrincipalGrant {
  return { principalID, roles: ["client"], operations: [...queryOperations], definitions, ...extra };
}
export function credentials(): StaticCredential[] {
  return [
    { token: "alice-token", grant: grant("alice") },
    { token: "bob-token", grant: grant("bob") },
    { token: "admin-token", grant: grant("operator", { roles: ["admin"], operations: [...queryOperations, "admin.adoptVersion", "client.submit"], managedPrincipalIDs: ["alice"] }) },
    { token: "all-admin-token", grant: grant("global-operator", { roles: ["admin"], managedPrincipalIDs: "*" }) },
    { token: "worker-token", grant: grant("alice", { roles: ["worker"] }) },
    { token: "unscoped-admin-token", grant: grant("operator", { roles: ["admin"] }) },
    { token: "operation-denied-token", grant: grant("alice", { operations: ["session.getInfo"] }) },
    { token: "definition-denied-token", grant: grant("alice", { definitions: [] }) },
    { token: "wrong-version-token", grant: grant("alice", { definitions: [{ kind: "agent", id: "test.agent", versions: ["2"] }] }) },
  ];
}
export function authentication(): StaticAuthentication { return new StaticAuthentication(credentials()); }

export function run(id = "alice-root", rootID = id, parentActionID: string | null = null): RunView {
  return {
    id, rootID, parentActionID, revision: 2, agent: { id: "test.agent", version: "1" },
    input: { message: `persisted ${id}` }, config: { source: "fixture" }, lifecycle: "suspended",
    continuation: { entry: "after-echo", state: { saved: true } },
    wait: null, outcome: null, cancelRequested: false, cancellation: null,
    blocked: { code: "VERSION_UNAVAILABLE", message: "Fixture awaits a node", details: { phase: "execution" } },
    limits: { maxDepth: 3, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null },
    rootActionCount: rootID === "alice-root" ? 2 : 0, frameCount: 1, createdAt: 100, updatedAt: 200, completedAt: null,
  };
}
export function action(): ActionView {
  const request = { key: "echo", kind: "capacity" as const, target: { id: "test.echo", version: "1" }, input: { echo: "durable" }, config: null };
  return {
    id: "alice-action", runID: "alice-root", revision: 3, original: request,
    request: { ...request, policies: [] }, status: "running",
    latestAttempt: { id: "attempt-1", number: 1, nodeID: "fixture-node", recovering: false,
      mode: "automatic-recovery", executeDispatched: true, startedAt: 150, finishedAt: null },
    executionCount: 1, checkpoint: { revision: 1, value: { offset: 42 } }, outcome: null,
    outcomeObservationID: null, cancelRequested: false, cancellation: null,
    blocked: { code: "RECONCILIATION_REQUIRED", message: "Awaiting provider evidence", details: null },
    recheckRequested: false, remoteRunID: null, latestObservation: null,
    createdAt: 110, updatedAt: 200, settledAt: null,
  };
}

export function seedConnection(path: string): void {
  const store = new SQLiteStore(path);
  try {
    const snapshot = action();
    const child = run("alice-child", "alice-root", "agent-parent");
    const parentRequest = { key: "child", kind: "agent" as const, target: child.agent, input: child.input, config: child.config };
    const parent: ActionView = { ...snapshot, id: "agent-parent", original: parentRequest,
      request: { ...parentRequest, policies: [] }, latestAttempt: null, executionCount: 0,
      checkpoint: { revision: 0, value: null }, blocked: null, remoteRunID: "alice-child" };
    const writes = [
      ...[["alice-root", "alice"], ["bob-root", "bob"]].map(([id, principal]) => write(
        "INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json) VALUES (?, ?, ?, ?, ?)",
        [id, principal, 2, 1, { json: run(id) as unknown as Json }],
      )),
      write("INSERT INTO runs(id,principal_id,revision,frame_count,snapshot_json) VALUES (?, ?, ?, ?, ?)",
        ["alice-child", "alice", 2, 1, { json: child as unknown as Json }]),
      write("INSERT INTO actions(id,run_id,action_key,revision,request_json,outcome_json,snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [snapshot.id, snapshot.runID, snapshot.request.key, snapshot.revision, { json: snapshot.request as unknown as Json }, null, { json: snapshot as unknown as Json }]),
      write("INSERT INTO actions(id,run_id,action_key,revision,request_json,outcome_json,snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [parent.id, parent.runID, parent.request.key, parent.revision, { json: parent.request as unknown as Json }, null, { json: parent as unknown as Json }]),
    ];
    for (const [principal, id] of [["alice", "alice-root"], ["bob", "bob-root"]]) {
      const request = { requestKey: "submit-shared", agent: { id: "test.agent", version: "1" }, input: { message: `persisted ${id}` }, config: { source: "fixture" } };
      writes.push(write("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [principal, request.requestKey, "submit", { json: request }, "fixture-fingerprint", "applied", { json: { runID: id, acceptedAt: 100, agent: request.agent } }, null, 100, 100]));
    }
    writes.push(write("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["alice", "cancel-key", "cancel", { json: { requestKey: "cancel-key", runID: "alice-root", reason: null } }, "fixture-cancel", "pending", null, null, 200, 200]));
    writes.push(write("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["alice", "rejected-key", "submit", { json: { requestKey: "rejected-key", agent: { id: "test.agent", version: "1" }, input: null, config: null } }, "fixture-rejection", "rejected", null,
        { json: { code: "INVALID_ARGUMENT", message: "Fixture validation rejection", disposition: "rejected", details: null, retryAfterMs: null } }, 200, 200]));
    writes.push(write("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ["agent", "test.agent", "1", 4, { json: { evaluation: "fixture-accepted" } }, 180]));
    writes.push(write("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["operator", "adopt-key", "adoptVersion", { json: { requestKey: "adopt-key", kind: "agent", ref: { id: "test.agent", version: "1" }, expectedRevision: 3, evidence: { evaluation: "fixture-accepted" } } }, "fixture-adopt", "applied",
        { json: { kind: "agent", id: "test.agent", ref: { id: "test.agent", version: "1" }, revision: 4, evidence: { evaluation: "fixture-accepted" }, updatedAt: 180 } }, null, 180, 180]));
    store.commit(batch("connection-fixture", writes));
  } finally { store.close(); }
}
