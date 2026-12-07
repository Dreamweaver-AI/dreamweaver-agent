import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually, nodesFixture } from "./fixtures/node.js";

test("T06 duplicate and altered Driver reports cannot overwrite the completed Run", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t);
  let report: any;
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const envelope = JSON.parse(body.toString());
      if (envelope.method === "report" && envelope.params.assignment?.driver) report = structuredClone(envelope);
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(await response.text());
    })().catch(() => outgoing.destroy());
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => new Promise<void>(resolve => proxy.close(() => resolve())));
  const address = proxy.address(); assert(address && typeof address !== "string");
  const worker = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run }) { return { kind: "complete", outcome: { kind: "succeeded", value: run.input }, remainingActions: "cancel" }; } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "report-replay", agent: agentRef, input: "o".repeat(70000), config: null });
  await eventually(() => {
    const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [receipt.runID])[0];
    return row && JSON.parse(row.snapshot_json as string).lifecycle === "completed" && report || false;
  }, "completed Run and captured Driver report");
  const first = await client.client.getRun({ runID: receipt.runID });
  async function replay(envelope: any, token = "worker-token") {
    const response = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ ...envelope, requestID: randomUUID() }) });
    return await response.json() as { ok: boolean };
  }
  assert.equal((await replay(report)).ok, true);
  assert.equal((await replay(report, "alice-token")).ok, false);
  const alteredInput = structuredClone(report); alteredInput.params.assignment.input.run.input = "forged";
  assert.equal((await replay(alteredInput)).ok, false);
  const alteredIncarnation = structuredClone(report); alteredIncarnation.params.assignment.incarnation = randomUUID();
  assert.equal((await replay(alteredIncarnation)).ok, false);
  const alteredDecision = structuredClone(report); alteredDecision.params.conclusion.decision.outcome.value = "forged";
  assert.equal((await replay(alteredDecision)).ok, false);
  assert.deepEqual(await client.client.getRun({ runID: receipt.runID }), first);
  assert.equal(JSON.parse(f.observer.query("SELECT report_json FROM driver_jobs WHERE run_id=?", [receipt.runID])[0]!.report_json as string).encoding, "driver-conclusion-ref-v1");
  assert.equal(f.observer.query("SELECT * FROM history WHERE subject_id=? AND type='core.complete'", [receipt.runID]).length, 1);
});
