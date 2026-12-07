import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { canonicalJson } from "../src/contract/index.js";
import { inspectVerifiedReport, verifyReportValue, type VerifiedReport } from "../src/persistence/report-verifier.js";
import { SQLiteStore, ValueStore, type ValuePublication } from "../src/persistence/index.js";

async function stage(values: ValueStore, id: string, data: Buffer): Promise<ValuePublication> {
  const ref = { id, owner: "owner", encoding: "utf8-v1", length: data.length, digest: createHash("sha256").update(data).digest("hex") };
  values.begin(ref);
  for (let offset = 0; offset < data.length; offset += 65_536) values.append(id, ref.owner, offset, data.subarray(offset, offset + 65_536));
  await values.seal(id, ref.owner); return ref;
}

test("report verifier returns bound lengths without transferring the native report", async t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-report-verifier-")), path = join(dir, "db.sqlite"), store = new SQLiteStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const report = { kind: "report", value: { payload: { kind: "succeeded", value: "界😀".repeat(30_000) }, evidence: { id: "receipt" }, measurements: [] } };
  const data = Buffer.from(canonicalJson(report)), values = new ValueStore(store, data.length * 2), ref = await stage(values, "report", data);
  let transferred = 0, verifiedReplies = 0; const post = Worker.prototype.postMessage, emit = Worker.prototype.emit;
  t.mock.method(Worker.prototype, "postMessage", function(this: Worker, message: unknown, ...rest: Parameters<Worker["postMessage"]> extends [unknown, ...infer R] ? R : never) {
    if (message && typeof message === "object" && "method" in message && (message.method === "read" || message.method === "compare")) {
      assert("bytes" in message && message.bytes instanceof Uint8Array && message.bytes.byteLength <= 65_536);
      assert.deepEqual(Object.keys(message).sort(), ["bytes", "id", "method"]); transferred++;
    }
    return post.call(this, message, ...rest);
  });
  t.mock.method(Worker.prototype, "emit", function(this: Worker, event: string | symbol, ...args: unknown[]) {
    if (event === "message" && args[0] && typeof args[0] === "object" && "result" in args[0]) {
      const result = args[0].result;
      if (result && typeof result === "object") {
        assert.deepEqual(Object.keys(result).sort(), ["digest", "evidenceBytes", "length", "payloadBytes", "valueBytes"]); verifiedReplies++;
      }
    }
    return emit.call(this, event, ...args);
  });
  const proof = await verifyReportValue(store, ref);
  assert.ok(transferred >= 4); assert.equal(verifiedReplies, 1);
  assert.deepEqual(inspectVerifiedReport(store, ref, proof), { valueBytes: Buffer.byteLength(canonicalJson(report.value)),
    payloadBytes: Buffer.byteLength(canonicalJson(report.value.payload)), evidenceBytes: Buffer.byteLength(canonicalJson(report.value.evidence)) });
  assert.throws(() => inspectVerifiedReport(store, ref, {} as VerifiedReport));
  assert.throws(() => inspectVerifiedReport(store, { ...ref, digest: "0".repeat(64) }, proof));
  const original = { ...ref }, pending = verifyReportValue(store, ref);
  ref.id = "changed-during-verification";
  const stable = await pending;
  assert.deepEqual(inspectVerifiedReport(store, original, stable), inspectVerifiedReport(store, original, proof));
  assert.throws(() => inspectVerifiedReport(store, ref, stable));
  const successor = new SQLiteStore(path);
  try { assert.throws(() => inspectVerifiedReport(store, original, proof)); }
  finally { successor.close(); }
});

test("report verifier rejects valid but noncanonical and malformed stored bytes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "harness-report-verifier-bad-")), path = join(dir, "db.sqlite"), store = new SQLiteStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const values = new ValueStore(store, 10_000);
  for (const [id, text] of [["noncanonical", '{"value":null,"kind":"report"}'], ["duplicate", '{"kind":"report","value":null,"value":1}'], ["envelope", '{"kind":"diagnostic","value":null}']] as const) {
    const ref = await stage(values, id, Buffer.from(text));
    await assert.rejects(verifyReportValue(store, ref));
  }
});
