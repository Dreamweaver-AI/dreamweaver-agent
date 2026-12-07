import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createQueryAccess } from "../src/execution/queries.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { grant, seedConnection } from "./fixtures/connection.js";

test("T20 Action fragment descriptor checks large ancestry bytes before materializing dependencies", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-descriptor-budget-")), path = join(directory, "db.sqlite");
  seedConnection(path);
  const db = new DatabaseSync(path), row = db.prepare("SELECT snapshot_json FROM runs WHERE id=?").get("alice-root")!;
  const run = JSON.parse(row.snapshot_json as string); run.input = "界".repeat(500_000);
  db.prepare("UPDATE runs SET snapshot_json=? WHERE id=?").run(JSON.stringify(run), "alice-root");
  const actualBytes = Number(db.prepare("SELECT length(CAST(snapshot_json AS BLOB)) AS n FROM runs WHERE id=?").get("alice-root")!.n); db.close();
  const store = new SQLiteStore(path); t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const queries = createQueryAccess(store), principal = grant("alice"), view = queries.authorizeAction("alice-action", principal);
  const allowed = Buffer.byteLength(JSON.stringify(view)) * 2; assert(actualBytes > allowed);
  const query = store.query.bind(store); let descriptorReads = 0;
  t.mock.method(store, "query", (sql: string, params?: Parameters<SQLiteStore["query"]>[1]) => {
    const rows = query(sql, params);
    if (/^SELECT id,principal_id,revision,frame_count,snapshot_json,parent_action_id,business_cancelled,business_terminal FROM runs WHERE id=\?/i.test(sql)
        && rows.some(item => typeof item.snapshot_json === "string" && Buffer.byteLength(item.snapshot_json) > allowed)) descriptorReads++;
    return rows;
  });
  const request = { protocolVersion: "harness/1" as const, requestID: "descriptor-budget", binding: { domainID: store.domainID, principalID: "alice" },
    method: "client.getAction" as const, params: { actionID: "alice-action" } };
  const descriptor = queries.prepareFragmentAuthorization(request, view, principal);
  assert.equal(descriptorReads, 0, "oversized ancestry must not be fetched into descriptor dependencies");
  assert.doesNotThrow(() => queries.authorizeFragmentDescriptor(request, descriptor, principal));
  const other = new DatabaseSync(path); other.prepare("UPDATE runs SET principal_id=? WHERE id=?").run("bob", "alice-root"); other.close();
  assert.throws(() => queries.authorizeFragmentDescriptor(request, descriptor, principal), (error: unknown) =>
    !!error && typeof error === "object" && "info" in error && (error.info as { code?: string }).code === "FORBIDDEN");
  t.diagnostic(JSON.stringify({ actionID: "alice-action", runID: "alice-root", snapshotBytes: actualBytes, descriptorBudget: allowed, descriptorReads, revoked: "FORBIDDEN" }));
});

test("T20 descriptor refuses an ancestor that grows between preflight and fetch", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-descriptor-race-")), path = join(directory, "db.sqlite");
  seedConnection(path); const store = new SQLiteStore(path); t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const queries = createQueryAccess(store), principal = grant("alice"), view = queries.authorizeAction("alice-action", principal);
  const allowed = Buffer.byteLength(JSON.stringify(view)) * 2, query = store.query.bind(store);
  let changed = false, oversizedReads = 0;
  t.mock.method(store, "query", (sql: string, params?: Parameters<SQLiteStore["query"]>[1]) => {
    const rows = query(sql, params);
    if (!changed && sql.includes(" AS bytes FROM runs WHERE id=?") && params?.[0] === "alice-root") {
      changed = true;
      const external = new DatabaseSync(path), row = external.prepare("SELECT snapshot_json FROM runs WHERE id=?").get("alice-root")!;
      const run = JSON.parse(row.snapshot_json as string); run.input = "界".repeat(500_000);
      external.prepare("UPDATE runs SET snapshot_json=? WHERE id=?").run(JSON.stringify(run), "alice-root"); external.close();
    }
    if (/^SELECT id,principal_id,revision,frame_count,snapshot_json,parent_action_id,business_cancelled,business_terminal FROM runs WHERE id=\?/i.test(sql)
      && rows.some(row => typeof row.snapshot_json === "string" && Buffer.byteLength(row.snapshot_json) > allowed)) oversizedReads++;
    return rows;
  });
  const request = { protocolVersion: "harness/1" as const, requestID: "descriptor-race", binding: { domainID: store.domainID, principalID: "alice" },
    method: "client.getAction" as const, params: { actionID: "alice-action" } };
  const descriptor = queries.prepareFragmentAuthorization(request, view, principal);
  assert.equal(changed, true, "external write occurred after the initial size query");
  assert.equal(oversizedReads, 0, "the fetch must repeat the size condition under its own SQLite view");
  assert.doesNotThrow(() => queries.authorizeFragmentDescriptor(request, descriptor, principal));
  t.diagnostic(JSON.stringify({ actionID: "alice-action", runID: "alice-root", mutatedBetweenReads: changed, oversizedReads, descriptorBudget: allowed }));
});
