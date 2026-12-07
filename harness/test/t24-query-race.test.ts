import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { RPCRequest } from "../src/contract/index.js";
import { createQueryAccess } from "../src/execution/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { authentication, seedConnection } from "./fixtures/connection.js";

const output = process.env.T24_OUTPUT ?? (() => {
  const artifacts = resolve(".artifacts");
  mkdirSync(artifacts, { recursive: true });
  return mkdtempSync(join(artifacts, "t24-query-race-"));
})();

for (const kind of ["run", "action"] as const) test(`T24 ${kind} revision changes during asynchronous query remain retryable`, async () => {
  const directory = join(output, `query-race-${kind}`); mkdirSync(directory);
  const path = join(directory, "coordinator.sqlite"); seedConnection(path);
  const store = new SQLiteStore(path), writer = new DatabaseSync(path);
  try {
    const table = kind === "run" ? "runs" : "actions", id = kind === "run" ? "alice-root" : "alice-action";
    const method = kind === "run" ? "client.getRun" : "client.getAction";
    const params = kind === "run" ? { runID: id } : { actionID: id };
    const request = { protocolVersion: "harness/1", requestID: "revision-race", binding: { domainID: store.domainID, principalID: "alice" }, method, params } as RPCRequest;
    const access = createQueryAccess(store), principal = authentication().authenticate("alice-token");
    let revisions = 0;
    const changeDuringRead = () => {
      const row = writer.prepare(`SELECT snapshot_json FROM ${table} WHERE id=?`).get(id)!;
      const snapshot = JSON.parse(row.snapshot_json as string); snapshot.revision++;
      writer.prepare(`UPDATE ${table} SET snapshot_json=?,revision=? WHERE id=?`).run(JSON.stringify(snapshot), snapshot.revision, id);
      revisions++; return principal;
    };
    await assert.rejects(Promise.resolve(access.handle(request, principal, changeDuringRead)), (error: unknown) => {
      const info = (error as { info: { code: string; disposition: string } }).info;
      assert.equal(info.code, "TRANSPORT_UNCERTAIN"); assert.equal(info.disposition, "uncertain"); return true;
    });
    assert.equal(revisions, 1);
    const current = await access.handle(request, principal, () => principal) as { revision: number };
    // connection fixture starts the root at 2 and the Capacity Action at 3.
    assert.equal(current.revision, kind === "run" ? 3 : 4);
  } finally { writer.close(); store.close(); }
});
