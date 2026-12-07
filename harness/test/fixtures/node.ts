import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { HarnessError } from "@dreamweaver_ai/agent/harness";
import type { Json, NodeMethod, NodeRPCMap, SessionBinding, ValidationPayload } from "../../src/contract/index.js";
import { startCoordinator, type CoordinatorOptions } from "../../src/bootstrap.js";
import { StaticAuthentication, type StaticCredential } from "../../src/message/index.js";
import { NODE_PROTOCOL_CAPABILITY } from "../../src/message/node-protocol-version.js";
import { SQLiteStore } from "../../src/persistence/index.js";
import { ManualClock } from "./control.js";
import { batch, write } from "./storage.js";

export const agentRef = { id: "test.agent", version: "1" };
export const capacityRef = { id: "test.echo", version: "1" };
export function nodeCredentials(): StaticCredential[] {
  return [
    { token: "alice-token", grant: { principalID: "alice", roles: ["client"], operations: ["client.submit", "client.getRun"], definitions: [{ kind: "agent", id: "test.agent" }, { kind: "capacity", id: "test.echo" }] } },
    { token: "worker-token", grant: { principalID: "worker", roles: ["worker"], operations: [], definitions: [{ kind: "agent", id: "test.agent" }, { kind: "capacity", id: "test.echo" }, { kind: "policy", id: "test.policy" }],
      nodeIDs: ["node-a", "node-b", "consumer-node"], nodeOperations: ["register", "renew", "claim", "report", "unregister"] } },
  ];
}
export function payload(extra: Partial<ValidationPayload> = {}): ValidationPayload {
  return { kind: "agent", ref: agentRef, phase: "input", value: { message: "full payload", nested: [1, false, null] }, config: { setting: "fixed" },
    principalID: "alice", operation: "client.submit", context: { requestKey: "pending-submit", agent: agentRef, input: { message: "full payload", nested: [1, false, null] }, config: { setting: "fixed" } }, ...extra };
}
export async function nodesFixture(t: TestContext, clock = new ManualClock(1_000), nodeOverrides: Partial<{ sessionTTLms: number; assignmentTTLms: number; heartbeatMs: number; pollMs: number }> = {}, testOnly?: { enableBoundReportTransfer: true }) {
  const directory = mkdtempSync(join(tmpdir(), "harness-t04-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const auth = new StaticAuthentication(nodeCredentials());
  const node = { clock, sessionTTLms: 1_000, assignmentTTLms: 100, heartbeatMs: 100, pollMs: 1, ...nodeOverrides };
  let service = await startCoordinator({ databasePath, authentication: auth, node }, testOnly);
  let retainedLimits: CoordinatorOptions["limits"];
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const resources: { close(): unknown | Promise<unknown> }[] = [];
  t.after(async () => {
    for (const resource of resources.reverse()) await resource.close();
    observer.close();
    await service.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, databasePath, auth, clock, observer, node,
    get endpoint() { return service.endpoint; },
    inspectRecovery() { return service.inspectRecovery(); },
    track<T extends { close(): unknown | Promise<unknown> }>(resource: T): T { resources.push(resource); return resource; },
    async restart(limits = retainedLimits) { await service.close(); service = await startCoordinator({ databasePath, authentication: auth, node, ...(limits ? { limits } : {}) }, testOnly); retainedLimits = limits; },
    async takeover() { const previous = service; service = await startCoordinator({ databasePath, authentication: auth, node, ...(retainedLimits ? { limits: retainedLimits } : {}) }, testOnly); resources.push(previous); return previous; },
  };
}

/** T05 is intentionally absent: only the legal preparation input is a fixture. */
export function seedRound(databasePath: string, observer: SQLiteStore, now: number, options: { roundID?: string; jobID?: string; timeoutMs?: number; payload?: ValidationPayload } = {}) {
  const roundID = options.roundID ?? randomUUID();
  const jobID = options.jobID ?? randomUUID();
  const timeoutMs = options.timeoutMs ?? 500;
  const contents = options.payload ?? payload();
  const store = new SQLiteStore(databasePath, { coordinatorEpoch: observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
  try {
    store.commit(batch(`fixture-round:${roundID}`, [
      write("INSERT INTO prepare_rounds(id,owner_kind,owner_id,principal_id,phase,number,prepare_timeout_ms,created_at,deadline_at,state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [roundID, "command", `command:${roundID}`, contents.principalID, "admission", 1, timeoutMs, now, now + timeoutMs, "pending"]),
      write("INSERT INTO validation_jobs(id,round_id,payload_json,state) VALUES (?, ?, ?, ?)", [jobID, roundID, { json: contents as unknown as Json }, "pending"]),
    ]));
  } finally { store.close(); }
  return { roundID, jobID, deadlineAt: now + timeoutMs, payload: contents };
}

export async function nodeRPC<M extends NodeMethod>(endpoint: string, binding: SessionBinding, method: M, params: NodeRPCMap[M]["params"], token = "worker-token"): Promise<NodeRPCMap[M]["result"]> {
  const response = await fetch(`${endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "harness-node-capability": NODE_PROTOCOL_CAPABILITY },
    body: JSON.stringify({ protocolVersion: "harness/1", requestID: randomUUID(), binding, method, params }) });
  const value = await response.json() as { ok: boolean; result: NodeRPCMap[M]["result"]; error: ConstructorParameters<typeof HarnessError>[0] };
  if (!value.ok) throw new HarnessError(value.error);
  assert.equal(response.status, 200);
  return value.result;
}
export function registration(nodeID = "node-a", incarnation = randomUUID()) {
  return { nodeID, incarnation, definitions: [{ kind: "agent" as const, ref: agentRef }], concurrency: { runs: 1, actions: 1 }, policies: [] };
}
export function rejects(code: string) { return (error: unknown) => error instanceof HarnessError && error.info.code === code && error.info.disposition === "rejected"; }

export async function eventually<T>(read: () => T | undefined | false | Promise<T | undefined | false>, description: string, timeoutMs = 3_000): Promise<T> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    const result = await read();
    if (result !== false && result !== undefined) return result;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${description}`);
}
