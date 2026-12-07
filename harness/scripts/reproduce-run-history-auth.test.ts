import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication, type StaticCredential } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { eventually } from "../test/fixtures/node.js";

test("revoked capacity definition is not leaked through Run history", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-p4-run-history-auth-")), databasePath = join(directory, "db.sqlite");
  const credentials = (capacity: boolean): StaticCredential[] => [
    { token: "alice", grant: { principalID: "alice", roles: ["client"], operations: ["client.submit", "client.getRun", "client.getAction", "client.getHistory"], definitions: [{ kind: "agent", id: "a" }, ...(capacity ? [{ kind: "capacity" as const, id: "c", versions: ["1"] }] : [])] } },
    { token: "worker", grant: { principalID: "worker", roles: ["worker"], operations: [], nodeIDs: ["n"], nodeOperations: ["register", "renew", "claim", "report", "unregister"], definitions: [{ kind: "agent", id: "a" }, { kind: "capacity", id: "c" }] } },
  ];
  const auth = new StaticAuthentication(credentials(true));
  const service = await startCoordinator({ databasePath, authentication: auth });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice" });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(async () => { release(); await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "n", concurrency: { runs: 1, actions: 1 } });
  node.registerCapacity({ ref: { id: "c", version: "1" }, validateInput() {}, validateOutput() {}, async execute() { await gate; return { payload: { kind: "succeeded", value: null }, evidence: null, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: { id: "a", version: "1" }, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "x", kind: "capacity", target: { id: "c", version: "1" }, input: "capacity-secret", config: null }], wait: { all: ["x"] } }; } });
  await node.start();
  const run = await client.client.submit({ requestKey: "run-history-auth", agent: { id: "a", version: "1" }, input: null, config: null });
  const action = await eventually(() => observer.query("SELECT id FROM actions WHERE run_id=?", [run.runID])[0], "accepted Action");
  auth.replace(credentials(false));
  await assert.rejects(client.client.getAction({ actionID: action.id as string }), (e: any) => e.info?.code === "FORBIDDEN");
  const history = await client.client.getHistory({ subject: { kind: "run", runID: run.runID } });
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: action.id, getAction: "FORBIDDEN", history }));
  assert(!JSON.stringify(history.items).includes("capacity-secret"), "revoked Action input leaked through Run history");
});
