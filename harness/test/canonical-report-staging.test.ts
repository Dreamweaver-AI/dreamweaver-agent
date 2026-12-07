import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJsonChunks } from "../src/contract/index.js";
import { CanonicalFragmentSender } from "../src/message/canonical-fragment-sender.js";
import { CanonicalReportStaging } from "../src/message/canonical-report-staging.js";
import { SQLiteStore, ValueStore } from "../src/persistence/index.js";

test("canonical report staging resumes by identity across restart and is not authoritative before publication", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-report-staging-")), path = join(directory, "store.sqlite");
  const original = { payload: { kind: "succeeded", value: "界😀".repeat(20_000) }, evidence: { id: "provider" }, measurements: [] };
  const sender = await CanonicalFragmentSender.create(canonicalJsonChunks(original), 1_000_000, "transfer-a");
  const owner = { domainID: "domain", principalID: "worker", nodeID: "node-a" };
  let store = new SQLiteStore(path), receiver = new CanonicalReportStaging(new ValueStore(store, 1_000_000), 1_000_000);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const first = sender.fragment(0);
  assert.deepEqual(await receiver.accept(owner, first, first.bytes), { complete: false, nextOffset: 65_536 });
  assert.equal(store.query("SELECT count(*) n FROM value_references")[0]!.n, 0);
  store.close(); store = new SQLiteStore(path); receiver = new CanonicalReportStaging(new ValueStore(store, 1_000_000), 1_000_000);
  assert.deepEqual(await receiver.accept(owner, first, first.bytes), { complete: false, nextOffset: 65_536 });
  const next = sender.fragment(65_536);
  await assert.rejects(receiver.accept({ ...owner, nodeID: "node-b" }, next, next.bytes), /unavailable/);
  let completed;
  for (let offset = 65_536; offset < sender.total; offset += 65_536) {
    const part = sender.fragment(offset);
    completed = await receiver.accept(owner, part, part.bytes);
  }
  assert(completed?.complete); assert.deepEqual(completed.value, original);
  assert.equal(store.query("SELECT state FROM value_manifests WHERE id=?", [completed.publication.id])[0]!.state, "sealed");
  assert.equal(store.query("SELECT count(*) n FROM value_references")[0]!.n, 0);
  store.commit({ operationID: "publish-report", kind: "test.publish_report", subjectID: "action", request: { id: completed.publication.id },
    valuePublications: [completed.publication], writes: [], evidence: null, result: null });
  assert.equal(store.query("SELECT state FROM value_manifests WHERE id=?", [completed.publication.id])[0]!.state, "published");
  assert.equal(store.query("SELECT count(*) n FROM value_references")[0]!.n, 1);
  store.close();
});

test("report staging rejects changed replay, noncanonical bytes and duplicate keys without publication", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-invalid-report-"));
  const store = new SQLiteStore(join(directory, "store.sqlite")), receiver = new CanonicalReportStaging(new ValueStore(store, 1_000_000), 1_000_000);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const owner = { domainID: "domain", principalID: "worker", nodeID: "node-a" };
  const data = Buffer.from(JSON.stringify({ value: "x".repeat(70_000) }));
  const meta = { transferID: "conflict", total: data.length, offset: 0, digest: createHash("sha256").update(data).digest("hex") };
  await receiver.accept(owner, meta, data.subarray(0, 65_536));
  await assert.rejects(receiver.accept(owner, meta, Buffer.alloc(65_536)), /replay differs/);
  for (const [index, source] of ['{"x" :1}', '{"x":1,"\\u0078":2}'].entries()) {
    const raw = Buffer.from(source), input = { transferID: `invalid-${index}`, offset: 0, total: raw.length, digest: createHash("sha256").update(raw).digest("hex") };
    await assert.rejects(receiver.accept(owner, input, raw), /canonical JSON|Duplicate JSON/);
  }
  assert.equal(store.query("SELECT count(*) n FROM value_references")[0]!.n, 0);
});
