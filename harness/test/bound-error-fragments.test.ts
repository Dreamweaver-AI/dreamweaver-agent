import assert from "node:assert/strict";
import { test } from "node:test";
import { harnessError } from "../src/contract/index.js";
import { BoundErrorFragments } from "../src/message/bound-error-fragments.js";

test("v4 error snapshots enforce quotas and release all reserved bytes after failure", async () => {
  const cache = new BoundErrorFragments(512), owner = { domainID: "domain", principalID: "worker", nodeID: "x".repeat(64) };
  await assert.rejects(cache.create(owner, "transfer", harnessError("STATE_CONFLICT", "界".repeat(1000)).info, 128), /capacity/);
  const first = await cache.create(owner, "transfer", harnessError("STATE_CONFLICT", "short").info, 128);
  assert.equal(first.offset, 0); assert(first.bytes.length <= 128); assert(first.total > first.bytes.length);
  const entry = cache.get(first.id); assert(entry);
  const next = cache.read(first.id, entry, first.bytes.length); assert.equal(next.offset, first.bytes.length);
  cache.release(first.id); assert.equal(cache.get(first.id), undefined);
  cache.close();
  await assert.rejects(cache.create(owner, "transfer", harnessError("STATE_CONFLICT", "short").info, 128), /capacity/);
});
