import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { barrier, ManualClock } from "./fixtures/control.js";
import { ExternalEffectStore, FileResources, startEffectServer } from "./fixtures/external-effects.js";

test("independent HTTP provider records repeated/conflicting requests without repeating effects", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-provider-"));
  const store = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const server = await startEffectServer(store);
  try {
    const send = (value: unknown) => fetch(`${server.url}/effects`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "original-action", value }),
    });
    const first = await send({ z: 2, a: [1, 2] });
    assert.equal(first.status, 200);
    const receipt: unknown = await first.json();
    const repeated = await send({ a: [1, 2], z: 2 });
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), receipt);
    let records = await (await fetch(`${server.url}/records`)).json() as ReturnType<ExternalEffectStore["records"]>;
    assert.equal(records.requests.length, 2);
    assert.equal(records.effects.length, 1);
    const conflicting = await send({ a: [2, 1], z: 2 });
    assert.equal(conflicting.status, 409);
    records = store.records();
    assert.equal(records.requests.length, 3);
    assert.equal(records.effects.length, 1);
    assert.deepEqual(records.effects[0], receipt);
    t.diagnostic(JSON.stringify({ providerRequests: records.requests.length, actualEffects: records.effects.length, receipt }));
  } finally {
    await server.close(); store.close();
  }
  const reopened = new ExternalEffectStore(join(directory, "provider.sqlite"));
  try { assert.equal(reopened.records().requests.length, 3); assert.equal(reopened.records().effects.length, 1); }
  finally { reopened.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("resource identity/content/version and actual writer log survive reopening", t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-resources-"));
  try {
    const first = new FileResources(directory);
    const written = first.write("opaque/resource", "first partial content", process.pid);
    assert.equal(written.version, 1);
    const reopened = new FileResources(directory);
    assert.deepEqual(reopened.read("opaque/resource"), written);
    assert.equal(reopened.read("other-resource"), null);
    const next = reopened.write("opaque/resource", "completed content", process.pid);
    assert.equal(next.version, 2);
    assert.deepEqual(reopened.read("opaque/resource"), next);
    assert.deepEqual(reopened.writes(), [written, next]);
    t.diagnostic(JSON.stringify({ resource: next, writerRecords: reopened.writes().length }));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("clock and barrier control competing work without sleeps", async () => {
  const clock = new ManualClock(1000);
  const held = barrier();
  let observed = 0;
  const work = (async () => { await held.gate(); observed = clock.now(); })();
  await held.reached;
  assert.equal(observed, 0);
  assert.equal(clock.advance(250), 1250);
  held.release();
  await work;
  assert.equal(observed, 1250);
  assert.throws(() => clock.advance(-1), RangeError);
});
