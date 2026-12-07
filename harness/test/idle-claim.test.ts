import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "../src/index.js";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

test("idle claims back off, then a real run is still claimed within the cap", { timeout: 20_000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 30_000, assignmentTTLms: 5_000, heartbeatMs: 5_000, pollMs: 20 });
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "complete", remainingActions: "cancel", outcome: { kind: "succeeded", value: "done" } };
  } });
  await node.start();
  const claimed = () => f.observer.query("SELECT COUNT(*) AS n FROM history WHERE type='validation.claimed'")[0]!.n as number;
  const before = claimed();
  await new Promise<void>(resolve => setTimeout(resolve, 450));
  const idle = claimed() - before;
  assert.ok(idle >= 2 && idle <= 8, `idle claims ${idle}`);
  const receipt = await client.client.submit({ requestKey: "idle-work", agent: agentRef, input: null, config: null });
  const done = await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    const view = row && JSON.parse(row.snapshot_json as string);
    return view?.outcome ? view : false;
  }, "run claimed after idle backoff", 2_000);
  assert.equal(done.outcome.value, "done");
  const stopStarted = performance.now();
  assert.equal((await node.stop({ mode: "interrupt", timeoutMs: 1_000 })).stopped, true);
  assert.ok(performance.now() - stopStarted < 500);
});
