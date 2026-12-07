import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { authentication, credentials, seedConnection } from "./fixtures/connection.js";

test("T20 large single Action and history items remain complete through SDK pagination", { timeout: 30000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-fragment-sqlite-")), databasePath = join(directory, "db.sqlite");
  seedConnection(databasePath);
  const auth = authentication(), service = await startCoordinator({ databasePath, authentication: auth, limits: { maxResponseBytes: 1024 } });
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await session.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const info = await session.getInfo(), large = "界".repeat(Math.ceil((info.maxResponseBytes + 100_000) / 3));
  // Controlled test fixture: inject a legacy-sized record after startup so the
  // ordinary compatibility floor does not mask the transport boundary.
  const db = new DatabaseSync(databasePath);
  try {
    const action = JSON.parse(db.prepare("SELECT snapshot_json FROM actions WHERE id='alice-action'").get()!.snapshot_json as string);
    action.checkpoint.value = { large };
    db.prepare("UPDATE actions SET snapshot_json=? WHERE id='alice-action'").run(JSON.stringify(action));
    const insert = db.prepare("INSERT INTO history(id,operation_id,type,subject_id,at,request_json,data_json,result_json,request_hash) VALUES(?,NULL,?,?,?, '{}', ?, 'null', '')");
    insert.run("fragment-event-1", "action.observed", "alice-action", 1000, JSON.stringify({ attemptID: "attempt-1", large }));
    insert.run("fragment-event-2", "action.blocked", "alice-action", 1001, JSON.stringify({ attemptID: "attempt-1", note: "next" }));
  } finally { db.close(); }
  assert(Buffer.byteLength(large) > info.maxResponseBytes);
  const view = await session.client.getAction({ actionID: "alice-action" });
  assert.equal((view.checkpoint.value as { large: string }).large, large);
  const page = await session.client.listActions({ runID: "alice-root", limit: 2 });
  assert.equal(page.items.length, 1); assert.equal(page.items[0]!.id, "alice-action"); assert(page.nextCursor);
  assert.equal((page.items[0]!.checkpoint.value as { large: string }).large, large);
  const nextPage = await session.client.listActions({ runID: "alice-root", limit: 2, cursor: page.nextCursor });
  assert.deepEqual(nextPage.items.map(item => item.id), ["agent-parent"]);
  const history = await session.client.getHistory({ subject: { kind: "action", actionID: "alice-action" }, limit: 2 });
  assert.equal(history.items.length, 1); assert.equal(history.items[0]!.id, "fragment-event-1"); assert(history.nextCursor);
  assert.equal((history.items[0]!.data as { large: string }).large, large);
  const nextHistory = await session.client.getHistory({ subject: { kind: "action", actionID: "alice-action" }, limit: 2, cursor: history.nextCursor });
  assert.equal(nextHistory.items[0]!.id, "fragment-event-2");

  const raw = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token",
    "harness-fragment-version": "2", "harness-fragment-limit": String(info.maxResponseBytes) }, body: JSON.stringify({ protocolVersion: "harness/1", requestID: "revoke-test",
    binding: session.binding, method: "client.getAction", params: { actionID: "alice-action" } }) });
  const id = raw.headers.get("harness-fragment-id"); assert(id);
  const offset = (await raw.arrayBuffer()).byteLength;
  const revoked = credentials(); revoked[0]!.grant.definitions = [{ kind: "agent", id: "test.agent", versions: ["1"] }]; auth.replace(revoked);
  const continuation = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
    body: JSON.stringify({ id, offset }) });
  assert.equal(continuation.status, 403);
  t.diagnostic(JSON.stringify({ maxResponseBytes: info.maxResponseBytes, recordBytes: Buffer.byteLength(large), actionID: "alice-action",
    historyIDs: ["fragment-event-1", "fragment-event-2"], revokedContinuation: continuation.status }));
});
