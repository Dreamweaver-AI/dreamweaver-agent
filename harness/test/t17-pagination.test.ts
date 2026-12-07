import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { action, authentication, credentials, grant, seedConnection } from "./fixtures/connection.js";

const reject = (code: string) => (error: unknown): boolean => {
  assert(error instanceof HarnessError); assert.equal(error.info.code, code); return true;
};

test("T17 SDK pages fix membership and history watermark, authenticate cursors and recheck access after restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t17-"));
  const databasePath = join(directory, "harness.sqlite");
  seedConnection(databasePath);
  const db = new DatabaseSync(databasePath);
  const addEvent = db.prepare("INSERT INTO history(id,operation_id,type,subject_id,at,request_json,data_json,result_json) VALUES (?,NULL,?,?,?, '{}',?, '{}')");
  addEvent.run("event-1", "run.frame_created", "alice-root", 101, JSON.stringify({ frameID: "frame-1", frameCount: 1 }));
  addEvent.run("event-2", "run.blocked", "alice-root", 102, JSON.stringify({ blocked: null }));
  // Private lifecycle records can include Core execution tokens and are never a public event.
  addEvent.run("private", "core.start", "alice-root", 103, JSON.stringify({ executionToken: "secret-token" }));
  const auth = authentication();
  let service = await startCoordinator({ databasePath, authentication: auth });
  let alice = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  try {
    const first = await alice.client.listActions({ runID: "alice-root", limit: 1 });
    const history = await alice.client.getHistory({ subject: { kind: "run", runID: "alice-root" }, limit: 1 });
    assert.deepEqual(first.items.map(item => item.id), ["alice-action"]); assert(first.nextCursor);
    assert.deepEqual(history.items.map(item => item.id), ["event-1"]); assert(history.nextCursor);
    const before = db.prepare("SELECT COUNT(*) count FROM history").get()!.count;
    const beforeTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const second = JSON.parse(db.prepare("SELECT snapshot_json FROM actions WHERE id='agent-parent'").get()!.snapshot_json as string);
    second.blocked = { code: "CHANGED", message: "committed between pages", details: null };
    db.prepare("UPDATE actions SET snapshot_json=? WHERE id=?").run(JSON.stringify(second), "agent-parent");
    const late = action(); late.id = "late-action"; late.original = { ...late.original, key: "late" }; late.request = { ...late.request, key: "late" };
    db.prepare("INSERT INTO actions(id,run_id,action_key,revision,request_json,outcome_json,snapshot_json) VALUES (?,?,?,?,?,NULL,?)")
      .run(late.id, late.runID, late.request.key, late.revision, JSON.stringify(late.request), JSON.stringify(late));
    addEvent.run("event-3", "run.blocked", "alice-root", 104, JSON.stringify({ blocked: { code: "NEW" } }));
    await assert.rejects(alice.client.listActions({ runID: "alice-root", limit: 2, cursor: first.nextCursor }), reject("INVALID_ARGUMENT"));
    await assert.rejects(alice.client.getHistory({ subject: { kind: "run", runID: "alice-root" }, limit: 1, cursor: first.nextCursor }), reject("INVALID_ARGUMENT"));
    const signatureStart = first.nextCursor.indexOf(".") + 1;
    const tampered = `${first.nextCursor.slice(0, signatureStart)}${first.nextCursor[signatureStart] === "A" ? "B" : "A"}${first.nextCursor.slice(signatureStart + 1)}`;
    await assert.rejects(alice.client.listActions({ runID: "alice-root", limit: 1, cursor: tampered }), reject("INVALID_ARGUMENT"));
    const admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
    try { await assert.rejects(admin.client.listActions({ runID: "alice-root", limit: 1, cursor: first.nextCursor }), reject("INVALID_ARGUMENT")); }
    finally { await admin.close(); }
    const otherPath = join(directory, "other.sqlite"); seedConnection(otherPath);
    const other = await startCoordinator({ databasePath: otherPath, authentication: authentication() });
    const otherClient = await connectHarness({ endpoint: other.endpoint, tokenProvider: () => "alice-token" });
    try {
      assert.notEqual(otherClient.binding.domainID, alice.binding.domainID);
      await assert.rejects(otherClient.client.listActions({ runID: "alice-root", limit: 1, cursor: first.nextCursor }), reject("INVALID_ARGUMENT"));
    } finally { await otherClient.close(); await other.close(); }
    auth.replace(credentials().map(entry => entry.token === "alice-token" ? { ...entry, grant: grant("alice", { definitions: [] }) } : entry));
    await assert.rejects(alice.client.listActions({ runID: "alice-root", limit: 1, cursor: first.nextCursor }), reject("FORBIDDEN"));
    auth.replace(credentials());
    await alice.close(); await service.close();
    service = await startCoordinator({ databasePath, authentication: auth });
    alice = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
    const remaining = await alice.client.listActions({ runID: "alice-root", limit: 1, cursor: first.nextCursor });
    assert.deepEqual(remaining.items.map(item => item.id), ["agent-parent"]);
    assert.equal(remaining.items[0]!.blocked?.code, "CHANGED"); assert.equal(remaining.nextCursor, null);
    const nextHistory = await alice.client.getHistory({ subject: { kind: "run", runID: "alice-root" }, limit: 1, cursor: history.nextCursor });
    assert.deepEqual(nextHistory.items.map(item => item.id), ["event-2"]); assert.equal(nextHistory.nextCursor, null);
    assert.equal(nextHistory.items[0]!.runID, "alice-root");
    assert.deepEqual((await alice.client.listActions({ runID: "alice-root" })).items.map(item => item.id), ["alice-action", "agent-parent", "late-action"]);
    assert.deepEqual((await alice.client.getHistory({ subject: { kind: "run", runID: "alice-root" } })).items.map(item => item.id), ["event-1", "event-2", "event-3"]);
    assert.equal(db.prepare("SELECT COUNT(*) count FROM history").get()!.count, Number(before) + 1);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all(), beforeTables);
  } finally {
    await alice.close(); await service.close(); db.close(); rmSync(directory, { recursive: true, force: true });
  }
});

test("T17 history pagination counts UTF-8 bytes in the complete HTTP response", async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t17-bytes-"));
  const databasePath = join(directory, "harness.sqlite");
  // Establish this domain's initial response budget before creating records.
  const initial = await startCoordinator({ databasePath, authentication: authentication(), limits: { maxResponseBytes: 2500 } });
  await initial.close();
  seedConnection(databasePath);
  const db = new DatabaseSync(databasePath);
  const add = db.prepare("INSERT INTO history(id,operation_id,type,subject_id,at,request_json,data_json,result_json) VALUES (?,NULL,'run.blocked','alice-root',1,'{}',?,'{}')");
  for (let i = 0; i < 3; i++) add.run(`bytes-${i}`, JSON.stringify({ text: "字".repeat(500) }));
  const service = await startCoordinator({ databasePath, authentication: authentication(), limits: { maxResponseBytes: 2500 } });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  try {
    let cursor: string | undefined;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
        body: JSON.stringify({ protocolVersion: "harness/1", requestID: `bytes-${i}`, binding: client.binding, method: "client.getHistory", params: { subject: { kind: "run", runID: "alice-root" }, limit: 3, ...(cursor ? { cursor } : {}) } }) });
      const bytes = Buffer.from(await response.arrayBuffer());
      assert(bytes.length <= 2500);
      const envelope = JSON.parse(bytes.toString()) as { ok: boolean; result: { items: { id: string }[]; nextCursor: string | null } };
      assert.equal(envelope.ok, true); assert.equal(envelope.result.items.length, 1);
      ids.push(envelope.result.items[0]!.id); cursor = envelope.result.nextCursor ?? undefined;
    }
    assert.deepEqual(ids, ["bytes-0", "bytes-1", "bytes-2"]); assert.equal(cursor, undefined);
  } finally { await client.close(); await service.close(); db.close(); rmSync(directory, { recursive: true, force: true }); }
});
