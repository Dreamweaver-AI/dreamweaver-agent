import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ActionReport } from "../../src/contract/index.js";
import type { SQLiteStore } from "../../src/persistence/index.js";

/** Inspect persisted bytes independently of the coordinator's authority. */
export function readStoredReport(store: SQLiteStore | DatabaseSync, row: Record<string, unknown>): ActionReport {
  if (row.report_value_id === null) return JSON.parse(row.report_json as string) as ActionReport;
  assert.equal(row.report_json, "null");
  assert.equal(typeof row.report_value_id, "string");
  const id = row.report_value_id as string;
  const query = (sql: string) => "query" in store ? store.query(sql, [id]) : store.prepare(sql).all(id);
  const manifest = query("SELECT * FROM value_manifests WHERE id=?")[0]!;
  assert(manifest);
  assert.equal(manifest.state, "published");
  const bytes = Buffer.concat(query("SELECT payload_blob FROM value_chunks WHERE value_id=? ORDER BY offset_bytes")
    .map(chunk => Buffer.from(chunk.payload_blob as Uint8Array)));
  assert.equal(bytes.length, manifest.total_bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.digest);
  return JSON.parse(bytes.toString("utf8")) as ActionReport;
}
