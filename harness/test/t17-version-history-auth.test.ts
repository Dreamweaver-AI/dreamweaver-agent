import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication, type StaticCredential } from "../src/message/index.js";

const forbidden = (error: unknown) => error instanceof HarnessError && error.info.code === "FORBIDDEN" && error.info.disposition === "rejected";
test("T17 version history checks each adopted Ref and rechecks permissions on later pages", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t17-version-auth-"));
  const credentials = (versions: string[]): StaticCredential[] => [
    { token: "admin", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.adoptVersion"], domainVersion: true, definitions: [{ kind: "agent", id: "a" }] } },
    { token: "reader", grant: { principalID: "reader", roles: ["client"], operations: ["client.getVersion", "client.getHistory"], definitions: [{ kind: "agent", id: "a", versions }] } },
    { token: "worker", grant: { principalID: "worker", roles: ["worker"], operations: [], nodeIDs: ["n"], nodeOperations: ["register", "renew", "claim", "report", "unregister"], definitions: [{ kind: "agent", id: "a" }] } },
  ];
  const auth = new StaticAuthentication(credentials(["1"]));
  const service = await startCoordinator({ databasePath: join(directory, "db.sqlite"), authentication: auth });
  const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin" });
  const reader = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "reader" });
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker" });
  t.after(async () => { await worker.close(); await reader.close(); await admin.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "n", concurrency: { runs: 1, actions: 1 } });
  for (const version of ["1", "2"]) node.registerAgent({ ref: { id: "a", version }, validateInput() {}, validateOutput() {}, advance() { throw new Error("not used"); } });
  await node.start();
  await admin.admin.adoptVersion({ requestKey: "first", kind: "agent", ref: { id: "a", version: "1" }, expectedRevision: 0, evidence: { version: 1 } });
  await admin.admin.adoptVersion({ requestKey: "second", kind: "agent", ref: { id: "a", version: "2" }, expectedRevision: 1, evidence: { secret: "version-2-data" } });
  const subject = { kind: "version" as const, definitionKind: "agent" as const, id: "a" };
  await assert.rejects(reader.client.getVersion({ kind: "agent", id: "a" }), forbidden);
  await assert.rejects(reader.client.getHistory({ subject, limit: 2 }), forbidden);
  const first = await reader.client.getHistory({ subject, limit: 1 });
  assert.equal(first.items.length, 1);
  assert.deepEqual((first.items[0]!.data as { pointer: { ref: { version: string } } }).pointer.ref.version, "1");
  assert(first.nextCursor);
  await assert.rejects(reader.client.getHistory({ subject, limit: 1, cursor: first.nextCursor }), forbidden);
  auth.replace(credentials(["2"]));
  await assert.rejects(reader.client.getHistory({ subject, limit: 1 }), forbidden);
  const second = await reader.client.getHistory({ subject, limit: 1, cursor: first.nextCursor });
  assert.equal(second.items.length, 1);
  assert.deepEqual((second.items[0]!.data as { pointer: { ref: { version: string } } }).pointer.ref.version, "2");
  assert.equal(second.nextCursor, null);
  t.diagnostic(JSON.stringify({ firstEventID: first.items[0]!.id, secondEventID: second.items[0]!.id,
    before: "only version 1", deniedWholePage: true, deniedNextPage: true, after: "only version 2", cursorReused: true }));
});
