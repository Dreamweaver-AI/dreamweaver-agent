import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { nodeCredentials, nodeRPC, nodesFixture, payload, registration, seedRound } from "./fixtures/node.js";
import { NODE_PROTOCOL_CAPABILITY } from "../src/message/node-protocol-version.js";
import { NodeService } from "../src/capacity/index.js";

for (const scenario of ["complete", "worker-ref", "business-ref", "session-expired", "assignment-replaced", "quiesced"] as const) {
  test(`T20 node claim continuation rechecks ${scenario}`, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
    const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const reg = registration(); await nodeRPC(f.endpoint, worker.binding, "register", reg);
    const round = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 100_000, payload: payload({ value: "x".repeat(8_000) }) });
    const claimRequestID = randomUUID(), requestID = randomUUID();
    const request = { protocolVersion: "harness/1", requestID, binding: worker.binding, method: "claim", params: { nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID } };
    const first = await fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { authorization: "Bearer worker-token", "content-type": "application/json", "harness-node-capability": NODE_PROTOCOL_CAPABILITY, "harness-node-response-fragments": "2", "harness-fragment-limit": "1024" }, body: JSON.stringify(request) });
    assert.equal(first.status, 200); assert.equal(first.headers.get("harness-fragment-version"), "2");
    const id = first.headers.get("harness-fragment-id")!; const firstBytes = Buffer.from(await first.arrayBuffer());
    const rows = f.observer.query("SELECT assignment_id,assignment_epoch FROM validation_jobs WHERE id=?", [round.jobID]);
    assert.equal(rows.length, 1); const original = rows[0]!;
    if (scenario === "worker-ref" || scenario === "business-ref") {
      const credentials = nodeCredentials(); credentials[scenario === "worker-ref" ? 1 : 0]!.grant.definitions = [];
      f.auth.replace(credentials);
    } else if (scenario === "session-expired") f.clock.advance(120_000);
    else if (scenario === "assignment-replaced") {
      f.clock.advance(20_001);
      const other = registration("node-b"); await nodeRPC(f.endpoint, worker.binding, "register", other);
      const replacement = await nodeRPC(f.endpoint, worker.binding, "claim", { nodeID: other.nodeID, incarnation: other.incarnation, claimRequestID: randomUUID() });
      assert(replacement.assignment); assert.notEqual(replacement.assignment.assignmentID, original.assignment_id);
    } else if (scenario === "quiesced") await nodeRPC(f.endpoint, worker.binding, "quiesce", { nodeID: reg.nodeID, incarnation: reg.incarnation });
    const next = async (offset: number) => fetch(`${f.endpoint}/v2/response-fragment`, { method: "POST", headers: { authorization: "Bearer worker-token", "content-type": "application/json" }, body: JSON.stringify({ id, offset }) });
    let response = await next(firstBytes.length);
    if (scenario !== "complete") {
      const failure = await response.json() as { ok: boolean; error: { code: string } };
      assert.equal(failure.ok, false); assert(["FORBIDDEN", "EXECUTION_FENCED", "NODE_STATE_INVALID"].includes(failure.error.code));
      t.diagnostic(JSON.stringify({ scenario, requestID, claimRequestID, roundID: round.roundID, jobID: round.jobID, assignmentID: original.assignment_id, assignmentEpoch: original.assignment_epoch, error: failure.error.code }));
    } else {
      const chunks = [firstBytes]; const total = Number(first.headers.get("harness-fragment-total"));
      while (true) { assert.equal(response.status, 200); chunks.push(Buffer.from(await response.arrayBuffer())); const offset = chunks.reduce((n, chunk) => n + chunk.length, 0); if (offset === total) break; response = await next(offset); }
      const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(envelope.requestID, requestID); assert.equal(envelope.result.assignment.assignmentID, original.assignment_id); assert.equal(envelope.result.assignment.payload.value, "x".repeat(8_000));
      t.diagnostic(JSON.stringify({ scenario, requestID, claimRequestID, roundID: round.roundID, jobID: round.jobID, assignmentID: original.assignment_id, assignmentEpoch: original.assignment_epoch, fragments: chunks.length }));
    }
    const receipt = f.observer.query("SELECT COUNT(*) AS n FROM history WHERE type=? AND subject_id=?", ["validation.claimed", reg.nodeID]);
    assert.equal(receipt[0]!.n, 1);
  });
}

for (const kind of ["single", "fragment"] as const) {
  test(`T20 ${kind} claim response revalidates worker definitions after asynchronous authorization`, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 20_000 });
    const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const reg = registration(); await nodeRPC(f.endpoint, worker.binding, "register", reg);
    const round = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 100_000, payload: payload({ value: "x".repeat(kind === "single" ? 10 : 8_000) }) });
    let entered!: () => void, release!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; }), releasePromise = new Promise<void>(resolve => { release = resolve; });
    const original = NodeService.prototype.authorizeClaimFragment;
    t.mock.method(NodeService.prototype, "authorizeClaimFragment", async function(this: NodeService, ...args: Parameters<NodeService["authorizeClaimFragment"]>) {
      await original.apply(this, args); entered(); await releasePromise;
    });
    t.after(() => release());
    const claimRequestID = randomUUID(), request = { protocolVersion: "harness/1", requestID: randomUUID(), binding: worker.binding, method: "claim",
      params: { nodeID: reg.nodeID, incarnation: reg.incarnation, claimRequestID } };
    const response = fetch(`${f.endpoint}/v1/node`, { method: "POST", headers: { authorization: "Bearer worker-token", "content-type": "application/json",
      "harness-node-capability": NODE_PROTOCOL_CAPABILITY, "harness-node-response-fragments": "2", "harness-fragment-limit": kind === "single" ? "10000" : "1024" }, body: JSON.stringify(request) });
    await enteredPromise;
    const credentials = nodeCredentials(); credentials[1]!.grant.definitions = []; f.auth.replace(credentials); release();
    const result = await (await response).json() as { ok: boolean; error: { code: string } };
    assert.equal(result.ok, false); assert.equal(result.error.code, "FORBIDDEN");
    assert.equal(f.observer.query("SELECT COUNT(*) n FROM history WHERE type='validation.claimed' AND subject_id=?", [reg.nodeID])[0]!.n, 1);
    assert.equal(f.observer.query("SELECT state FROM validation_jobs WHERE id=?", [round.jobID])[0]!.state, "assigned");
  });
}
