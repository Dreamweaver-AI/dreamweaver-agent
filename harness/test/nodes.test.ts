import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectHarness, type AgentDriver, type Json } from "@dreamweaver_ai/agent/harness";
import { NodeService } from "../src/capacity/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { getDefinitionAvailability } from "../src/evolution/index.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodeRPC, nodesFixture, payload, registration, rejects, seedRound } from "./fixtures/node.js";

function driver(validateInput: AgentDriver["validateInput"] = () => {}) : AgentDriver {
  return { ref: agentRef, validateInput, validateOutput() {}, advance() { throw new Error("T04 must never call advance"); } };
}
function identity(value: { nodeID: string; incarnation: string }) { return { nodeID: value.nodeID, incarnation: value.incarnation }; }
async function worker(fixture: Awaited<ReturnType<typeof nodesFixture>>) {
  return fixture.track(await connectHarness({ endpoint: fixture.endpoint, tokenProvider: () => "worker-token" }));
}
function row(fixture: Awaited<ReturnType<typeof nodesFixture>>, jobID: string) { return fixture.observer.query("SELECT * FROM validation_jobs WHERE id=?", [jobID])[0]!; }
function service(fixture: Awaited<ReturnType<typeof nodesFixture>>) {
  const store = new SQLiteStore(fixture.databasePath, { clock: fixture.clock, coordinatorEpoch: fixture.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number });
  fixture.track(store);
  return new NodeService(store, fixture.node);
}

test("T04 package SDK registers fixed definitions before start and runs real input/output validators only", async t => {
  const f = await nodesFixture(t);
  const session = await worker(f);
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const inputs: Json[] = [];
  const outputs: Json[] = [];
  const v2Inputs: Json[] = [];
  node.registerAgent(driver(input => { inputs.push(input); if (input === "reject-me") throw new Error("invalid application input"); }));
  assert.throws(() => node.registerAgent(driver()), rejects("DUPLICATE_DEFINITION"));
  node.registerAgent({ ...driver(input => v2Inputs.push(input)), ref: { ...agentRef, version: "2" } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput(output) { outputs.push(output); },
    async execute() { throw new Error("T04 must never call execute"); }, async reconcile() { throw new Error("T04 must never call reconcile"); } },
    { create() { throw new Error("pure validation must not create dependencies"); } });
  node.registerPolicy({ ref: { id: "test.policy", version: "1" } });
  assert.throws(() => node.registerPolicy({ ref: { id: "test.policy", version: "1" } }), rejects("DUPLICATE_DEFINITION"));
  const input = seedRound(f.databasePath, f.observer, f.clock.now());
  const invalid = seedRound(f.databasePath, f.observer, f.clock.now(), { payload: payload({ value: "reject-me" }) });
  const output = seedRound(f.databasePath, f.observer, f.clock.now(), { payload: payload({ kind: "capacity", ref: capacityRef, phase: "output", value: { result: [1, 2, 3] } }) });
  const v2 = seedRound(f.databasePath, f.observer, f.clock.now(), { payload: payload({ ref: { ...agentRef, version: "2" }, value: { only: "version two" } }) });
  const epoch = f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch;
  await node.start();
  assert.throws(() => node.registerAgent(driver()), rejects("NODE_STATE_INVALID"));
  await assert.rejects(async () => node.start(), rejects("NODE_STATE_INVALID"));
  await eventually(() => [input, invalid, output, v2].every(job => row(f, job.jobID).state === "accepted") || false, "all real validator reports");
  assert.equal(inputs.length, 2);
  assert(inputs.some(value => value === "reject-me"));
  assert(inputs.some(value => JSON.stringify(value) === JSON.stringify(input.payload.value)));
  assert.deepEqual(v2Inputs, [{ only: "version two" }]);
  assert.deepEqual(outputs, [{ result: [1, 2, 3] }]);
  assert.equal(JSON.parse(row(f, invalid.jobID).report_json as string).valid, false);
  assert.equal(JSON.parse(row(f, input.jobID).report_json as string).valid, true);
  assert.deepEqual(JSON.parse(row(f, input.jobID).payload_json as string), input.payload);
  assert.equal(f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch, epoch);
  assert.deepEqual(await node.stop({ mode: "interrupt", timeoutMs: 500 }), { stopped: true, remainingRunIDs: [], remainingActionIDs: [] });
  await assert.rejects(async () => node.start(), rejects("NODE_STATE_INVALID"));
  assert.equal(f.observer.query("SELECT * FROM definition_catalog").length, 4);
});

test("T04 independent installed consumer creates and starts a node using only the package name", { timeout: 15_000 }, async t => {
  const f = await nodesFixture(t);
  const consumerProject = join(f.directory, "consumer");
  const installed = join(consumerProject, "node_modules", "@dreamweaver_ai", "agent");
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(consumerProject, "package.json"), JSON.stringify({ private: true, type: "module" }));
  cpSync(fileURLToPath(new URL("../../package.json", import.meta.url)), join(installed, "package.json"));
  cpSync(fileURLToPath(new URL("../../dist/", import.meta.url)), join(installed, "dist"), { recursive: true });
  writeFileSync(join(consumerProject, "consumer.mjs"), readFileSync(new URL("./consumer/node-runtime.ts", import.meta.url), "utf8"));
  const result = await promisify(execFile)(process.execPath, ["consumer.mjs", f.endpoint], { cwd: consumerProject, windowsHide: true, timeout: 10_000 });
  const evidence = JSON.parse(result.stdout);
  assert.equal(evidence.started, true);
  assert.notEqual(evidence.pid, process.pid);
  assert.equal(f.observer.query("SELECT * FROM definition_catalog").length, 1);
});

test("T04 official node retries lost registration, claim and report responses with the original semantic identity", async t => {
  const f = await nodesFixture(t);
  const job = seedRound(f.databasePath, f.observer, f.clock.now());
  const attempts = new Map<string, unknown[]>();
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const request = JSON.parse(body.toString()) as { method: string; params: unknown };
      const calls = attempts.get(request.method) ?? [];
      calls.push(request.params); attempts.set(request.method, calls);
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const responseBody = await response.text();
      if (["register", "claim", "report"].includes(request.method) && calls.length === 1) { outgoing.destroy(); return; }
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(responseBody);
    })().catch(error => outgoing.destroy(error));
  });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const address = proxy.address(); assert(address && typeof address !== "string");
  const session = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  let validations = 0;
  node.registerAgent(driver(value => { validations += 1; assert.deepEqual(value, job.payload.value); }));
  await node.start();
  await eventually(() => (attempts.get("report")?.length ?? 0) >= 2 && row(f, job.jobID).state === "accepted" || false, "official node report retry");
  for (const method of ["register", "claim", "report"]) {
    const calls = attempts.get(method)!;
    assert(calls.length >= 2);
    assert.deepEqual(calls[1], calls[0], `${method} retry must retain its semantic identity and content`);
  }
  assert.equal(validations, 1);
  assert.equal(row(f, job.jobID).assignment_epoch, 1);
  await session.close();
});

test("T04 active node identity conflicts, expiry replacement and incarnation fencing are durable", async t => {
  const f = await nodesFixture(t);
  const session = await worker(f);
  const binding = session.binding;
  const first = registration();
  const registered = await nodeRPC(f.endpoint, binding, "register", first);
  assert.deepEqual(await nodeRPC(f.endpoint, binding, "register", first), registered);
  await assert.rejects(nodeRPC(f.endpoint, binding, "register", registration("node-a")), rejects("NODE_STATE_INVALID"));
  await assert.rejects(nodeRPC(f.endpoint, binding, "register", { ...first, concurrency: { runs: 2, actions: 1 } }), rejects("REQUEST_CONFLICT"));
  f.clock.advance(1_000);
  const replacement = registration("node-a");
  await nodeRPC(f.endpoint, binding, "register", replacement);
  await assert.rejects(nodeRPC(f.endpoint, binding, "renew", { ...identity(first), renewRequestID: "old-renew" }), rejects("EXECUTION_FENCED"));
  await nodeRPC(f.endpoint, binding, "unregister", identity(first));
  assert.equal(f.observer.query("SELECT state FROM node_sessions WHERE incarnation=?", [replacement.incarnation])[0]!.state, "online");
  await assert.rejects(nodeRPC(f.endpoint, binding, "claim", { ...identity(first), claimRequestID: "old-incarnation" }), rejects("EXECUTION_FENCED"));
  assert.equal(f.observer.query("SELECT * FROM definition_catalog").length, 1);
});

test("T04 worker node/definition grants and original business subject are checked independently", async t => {
  const f = await nodesFixture(t);
  const session = await worker(f);
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "register", registration("not-granted")), rejects("FORBIDDEN"));
  await assert.rejects(nodeRPC(f.endpoint, { ...session.binding, principalID: "alice" }, "register", registration()), rejects("SESSION_MISMATCH"));
  await assert.rejects(nodeRPC(f.endpoint, { ...session.binding, principalID: "alice" }, "register", registration(), "alice-token"), rejects("FORBIDDEN"));
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "register", { ...registration(), definitions: [{ kind: "agent", ref: { id: "not-granted", version: "1" } }] }), rejects("FORBIDDEN"));
  const registered = registration();
  await nodeRPC(f.endpoint, session.binding, "register", registered);
  const job = seedRound(f.databasePath, f.observer, f.clock.now());
  const entries = nodeCredentials();
  entries[0]!.grant.definitions = [];
  f.auth.replace(entries);
  const claim = await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(registered), claimRequestID: "original-authority-denied" });
  assert.equal(claim.assignment, null);
  assert.equal(row(f, job.jobID).state, "pending");
  f.auth.replace(nodeCredentials());
  const assigned = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(registered), claimRequestID: "original-authority-restored" })).assignment!;
  assert(!("driver" in assigned) && !("finalize" in assigned) && !("start" in assigned) && !("action" in assigned) && !("wake" in assigned));
  assert.equal(assigned.payload.principalID, "alice");
  assert.deepEqual(assigned.payload, job.payload);
  const revoke = nodeCredentials();
  revoke[0]!.grant.operations = [];
  f.auth.replace(revoke);
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "report", { ...identity(registered), assignment: assigned, conclusion: { valid: true, issue: null } }), rejects("FORBIDDEN"));
  assert.equal(row(f, job.jobID).state, "assigned");
});

test("T04 lost HTTP claim response replays the exact assignment and conflicting identities are rejected", async t => {
  const f = await nodesFixture(t);
  const session = await worker(f);
  const registered = registration();
  await nodeRPC(f.endpoint, session.binding, "register", registered);
  const job = seedRound(f.databasePath, f.observer, f.clock.now());
  let dropped = false;
  const proxy = createServer((incoming, outgoing) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const upstream = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const responseBody = await upstream.text();
      if (!dropped && JSON.parse(body.toString()).method === "claim") { dropped = true; outgoing.destroy(); return; }
      outgoing.writeHead(upstream.status, { "content-type": "application/json" }); outgoing.end(responseBody);
    })().catch(error => outgoing.destroy(error));
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const address = proxy.address(); assert(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const request = { ...identity(registered), claimRequestID: "claim-response-dropped" };
  await assert.rejects(nodeRPC(endpoint, session.binding, "claim", request));
  const persisted = row(f, job.jobID);
  const replay = await nodeRPC(endpoint, session.binding, "claim", request);
  assert(replay.assignment && !("action" in replay.assignment));
  assert.equal(replay.assignment?.assignmentID, persisted.assignment_id);
  assert.equal(replay.assignment?.assignmentEpoch, 1);
  assert.equal(replay.assignment?.deadlineAt, f.clock.now() + 100);
  assert.deepEqual(await nodeRPC(endpoint, session.binding, "claim", request), replay);
  const report = { ...identity(registered), assignment: replay.assignment!, conclusion: { valid: true, issue: null } };
  assert.deepEqual(await nodeRPC(endpoint, session.binding, "report", report), { conclusion: report.conclusion });
  assert.deepEqual(await nodeRPC(endpoint, session.binding, "report", report), { conclusion: report.conclusion });
  await assert.rejects(nodeRPC(endpoint, session.binding, "report", { ...report, conclusion: { valid: false, issue: { code: "CHANGED", message: "different conclusion", details: null } } }), rejects("REQUEST_CONFLICT"));
  await assert.rejects(nodeRPC(endpoint, session.binding, "report", { ...report, assignment: { ...report.assignment, payload: { ...job.payload, value: "different" } } }), rejects("REQUEST_CONFLICT"));
  assert.equal(row(f, job.jobID).assignment_epoch, 1);
  await assert.rejects(nodeRPC(endpoint, session.binding, "claim", { ...request, nodeID: "node-b" }), rejects("REQUEST_CONFLICT"));
  await nodeRPC(endpoint, session.binding, "unregister", identity(registered));
  f.clock.advance(101);
  assert.deepEqual(await nodeRPC(endpoint, session.binding, "report", report), { conclusion: report.conclusion });
  f.clock.advance(400);
  await assert.rejects(nodeRPC(endpoint, session.binding, "report", report), rejects("EXECUTION_FENCED"));
});

test("T04 two workers reassign stable jobs and fence old assignments without extending round deadline", async t => {
  const f = await nodesFixture(t);
  const session = await worker(f);
  const a = registration(); const b = registration("node-b");
  await nodeRPC(f.endpoint, session.binding, "register", a);
  await nodeRPC(f.endpoint, session.binding, "register", b);
  const job = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 150 });
  const first = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(a), claimRequestID: "claim-a" })).assignment!;
  assert(!("driver" in first) && !("finalize" in first) && !("start" in first) && !("action" in first) && !("wake" in first));
  f.clock.advance(100);
  const second = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(b), claimRequestID: "claim-b" })).assignment!;
  assert(!("driver" in second) && !("finalize" in second) && !("start" in second) && !("action" in second) && !("wake" in second));
  assert.equal(second.jobID, first.jobID);
  assert.notEqual(second.assignmentID, first.assignmentID);
  assert.equal(second.assignmentEpoch, first.assignmentEpoch + 1);
  assert.equal(second.deadlineAt, job.deadlineAt);
  assert.equal(second.roundDeadlineAt, first.roundDeadlineAt);
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "claim", { ...identity(a), claimRequestID: "claim-a" }), rejects("EXECUTION_FENCED"));
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "report", { ...identity(a), assignment: first, conclusion: { valid: true, issue: null } }), rejects("EXECUTION_FENCED"));
  await nodeRPC(f.endpoint, session.binding, "report", { ...identity(b), assignment: second, conclusion: { valid: true, issue: null } });
  assert.equal(row(f, job.jobID).assignment_epoch, 2);
});

test("T04 worker ownership, offline reassignment and replacement incarnations isolate every former reporter", async t => {
  const f = await nodesFixture(t);
  const entries = nodeCredentials();
  entries.push({ token: "second-worker-token", grant: { ...entries[1]!.grant, principalID: "different-worker" } });
  f.auth.replace(entries);
  const session = await worker(f);
  const other = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "second-worker-token" }));
  const a = registration(); const b = registration("node-b");
  await nodeRPC(f.endpoint, session.binding, "register", a);
  await nodeRPC(f.endpoint, session.binding, "register", b);
  const job = seedRound(f.databasePath, f.observer, f.clock.now());
  const first = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(a), claimRequestID: "owned-by-original-worker" })).assignment!;
  assert(!("driver" in first) && !("finalize" in first) && !("start" in first) && !("action" in first) && !("wake" in first));
  await assert.rejects(nodeRPC(f.endpoint, other.binding, "renew", { ...identity(a), renewRequestID: "foreign-worker-renew" }, "second-worker-token"), rejects("FORBIDDEN"));
  await assert.rejects(nodeRPC(f.endpoint, other.binding, "claim", { ...identity(a), claimRequestID: "foreign-worker-claim" }, "second-worker-token"), rejects("FORBIDDEN"));
  await assert.rejects(nodeRPC(f.endpoint, other.binding, "report", { ...identity(a), assignment: first, conclusion: { valid: true, issue: null } }, "second-worker-token"), rejects("FORBIDDEN"));
  assert(first.deadlineAt > f.clock.now());
  await nodeRPC(f.endpoint, session.binding, "unregister", identity(a));
  const second = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(b), claimRequestID: "offline-owner-reassignment" })).assignment!;
  assert(!("driver" in second) && !("finalize" in second) && !("start" in second) && !("action" in second) && !("wake" in second));
  assert.equal(second.jobID, first.jobID);
  assert.equal(second.assignmentEpoch, first.assignmentEpoch + 1);
  assert.equal(f.clock.now(), 1_000, "the old assignment has not expired when offline reassignment occurs");
  await nodeRPC(f.endpoint, session.binding, "unregister", identity(b));
  const restarted = registration("node-a");
  await nodeRPC(f.endpoint, session.binding, "register", restarted);
  const current = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(restarted), claimRequestID: "new-incarnation-reassignment" })).assignment!;
  assert(!("driver" in current) && !("finalize" in current) && !("start" in current) && !("action" in current) && !("wake" in current));
  assert.equal(current.jobID, job.jobID);
  assert.equal(current.assignmentEpoch, first.assignmentEpoch + 2);
  assert.equal(current.incarnation, restarted.incarnation);
  assert.equal(current.roundDeadlineAt, first.roundDeadlineAt);
  assert.equal(current.roundDeadlineAt, job.deadlineAt);
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "report", { ...identity(a), assignment: first, conclusion: { valid: true, issue: null } }), rejects("EXECUTION_FENCED"));
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "report", { ...identity(b), assignment: second, conclusion: { valid: true, issue: null } }), rejects("EXECUTION_FENCED"));
  await nodeRPC(f.endpoint, session.binding, "report", { ...identity(restarted), assignment: current, conclusion: { valid: true, issue: null } });
  assert.equal(row(f, job.jobID).assignment_epoch, 3);
  assert.equal(row(f, job.jobID).state, "accepted");
});

test("T04 catalog, original assignments and absolute preparation deadlines survive coordinator restart", async t => {
  const f = await nodesFixture(t);
  let session = await worker(f);
  const registered = registration();
  await nodeRPC(f.endpoint, session.binding, "register", registered);
  const descriptor = { kind: "agent" as const, ref: agentRef };
  assert.deepEqual(getDefinitionAvailability(f.observer, descriptor, f.clock.now()), { known: true,
    nodes: [{ nodeID: registered.nodeID, incarnation: registered.incarnation, expiresAt: f.clock.now() + 1_000 }] });
  assert.deepEqual(getDefinitionAvailability(f.observer, { ...descriptor, ref: { ...agentRef, version: "unknown" } }, f.clock.now()), { known: false, nodes: [] });
  const job = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 150 });
  const request = { ...identity(registered), claimRequestID: "before-restart" };
  const first = await nodeRPC(f.endpoint, session.binding, "claim", request);
  await f.restart();
  session = await worker(f);
  assert.deepEqual(await nodeRPC(f.endpoint, session.binding, "claim", request), first);
  f.clock.advance(100);
  const second = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(registered), claimRequestID: "after-restart" })).assignment!;
  assert(!("driver" in second) && !("finalize" in second) && !("start" in second) && !("action" in second) && !("wake" in second));
  assert.equal(second.roundDeadlineAt, job.deadlineAt);
  assert.equal(second.deadlineAt, job.deadlineAt);
  await nodeRPC(f.endpoint, session.binding, "unregister", identity(registered));
  assert.equal(f.observer.query("SELECT * FROM definition_catalog").length, 1);
  assert.deepEqual(getDefinitionAvailability(f.observer, descriptor, f.clock.now()), { known: true, nodes: [] });
  await f.restart();
  assert.equal(f.observer.query("SELECT * FROM definition_catalog").length, 1);
  assert.deepEqual(getDefinitionAvailability(f.observer, descriptor, f.clock.now()), { known: true, nodes: [] });
  assert.equal(f.observer.query("SELECT deadline_at FROM prepare_rounds WHERE id=?", [job.roundID])[0]!.deadline_at, job.deadlineAt);
});

test("T04 expired/superseded unassigned rounds close and stale reports cannot revive them", async t => {
  const f = await nodesFixture(t);
  const unused = seedRound(f.databasePath, f.observer, f.clock.now());
  service(f).endRound(unused.roundID, "superseded");
  assert.equal(row(f, unused.jobID).state, "superseded");
  assert.equal(row(f, unused.jobID).assignment_id, null);
  const expired = seedRound(f.databasePath, f.observer, f.clock.now(), { timeoutMs: 10 });
  f.clock.advance(10);
  service(f).endRound(expired.roundID, "expired");
  assert.equal(row(f, expired.jobID).state, "superseded");
  const session = await worker(f);
  const registered = registration(); await nodeRPC(f.endpoint, session.binding, "register", registered);
  const old = seedRound(f.databasePath, f.observer, f.clock.now());
  const assigned = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(registered), claimRequestID: "before-round-supersession" })).assignment!;
  assert(!("driver" in assigned) && !("finalize" in assigned) && !("start" in assigned) && !("action" in assigned) && !("wake" in assigned));
  service(f).endRound(old.roundID, "superseded");
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "report", { ...identity(registered), assignment: assigned, conclusion: { valid: true, issue: null } }), rejects("EXECUTION_FENCED"));
});

test("T04 stale coordinator endpoints cannot register, allocate or adopt validation conclusions", async t => {
  const f = await nodesFixture(t);
  const session = await worker(f);
  const registered = registration(); await nodeRPC(f.endpoint, session.binding, "register", registered);
  const job = seedRound(f.databasePath, f.observer, f.clock.now());
  const assigned = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(registered), claimRequestID: "before-takeover" })).assignment!;
  assert(!("driver" in assigned) && !("finalize" in assigned) && !("start" in assigned) && !("action" in assigned) && !("wake" in assigned));
  const previous = await f.takeover();
  for (const operation of [
    () => nodeRPC(previous.endpoint, session.binding, "claim", { ...identity(registered), claimRequestID: "stale-claim" }),
    () => nodeRPC(previous.endpoint, session.binding, "register", registration("node-b")),
    () => nodeRPC(previous.endpoint, session.binding, "report", { ...identity(registered), assignment: assigned, conclusion: { valid: true, issue: null } }),
  ]) await assert.rejects(operation(), rejects("EXECUTION_FENCED"));
  assert.equal(row(f, job.jobID).state, "assigned");
  await nodeRPC(f.endpoint, session.binding, "report", { ...identity(registered), assignment: assigned, conclusion: { valid: true, issue: null } });
  assert.equal(row(f, job.jobID).state, "accepted");
});

test("T04 creation and registration failures do not leave partially persisted atomic records", async t => {
  const f = await nodesFixture(t);
  const coordinator = service(f);
  const contents = payload();
  assert.throws(() => coordinator.createRound({ roundID: "failed-round", ownerKind: "command", ownerID: "command-failed", principalID: "alice", phase: "admission", timeoutMs: 500,
    jobs: [{ jobID: "same-job", payload: contents }, { jobID: "same-job", payload: contents }] }));
  assert.equal(f.observer.query("SELECT * FROM prepare_rounds WHERE id='failed-round'").length, 0);
  assert.equal(f.observer.query("SELECT * FROM validation_jobs WHERE id='same-job'").length, 0);
  const session = await worker(f);
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "register", { ...registration(), definitions: [{ kind: "agent", ref: agentRef }, { kind: "capacity", ref: { id: "ungranted", version: "1" } }] }), rejects("FORBIDDEN"));
  assert.equal(f.observer.query("SELECT * FROM definition_catalog").length, 0);
  assert.equal(f.observer.query("SELECT * FROM node_sessions").length, 0);
});

test("T04 preparation identity and replacement persist exact contents without restarting the total budget", async t => {
  const f = await nodesFixture(t);
  const coordinator = service(f);
  const firstPayload = payload();
  const request = { roundID: "created-round", ownerKind: "command" as const, ownerID: "command-created", principalID: "alice", phase: "admission", timeoutMs: 150,
    jobs: [{ jobID: "created-job", payload: firstPayload }] };
  const created = coordinator.createRound(request);
  f.clock.advance(40);
  assert.deepEqual(coordinator.createRound(request), created);
  assert.throws(() => coordinator.createRound({ ...request, timeoutMs: 160 }), (error: unknown) => error instanceof Error && "info" in error && (error.info as { code: string }).code === "REQUEST_CONFLICT");
  const session = await worker(f);
  const registered = registration(); await nodeRPC(f.endpoint, session.binding, "register", registered);
  const first = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(registered), claimRequestID: "old-payload" })).assignment!;
  assert(!("driver" in first) && !("finalize" in first) && !("start" in first) && !("action" in first) && !("wake" in first));
  const replacement = { roundID: request.roundID, requestID: "replace-input", jobs: [{ jobID: "replacement-job", payload: payload({ value: { replacement: true }, context: { original: "fixed candidate two" } }) }] };
  coordinator.replaceJobs(replacement);
  coordinator.replaceJobs(replacement);
  assert.equal(row(f, "created-job").state, "superseded");
  assert.equal(f.observer.query("SELECT deadline_at FROM prepare_rounds WHERE id=?", [request.roundID])[0]!.deadline_at, created.deadlineAt);
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "report", { ...identity(registered), assignment: first, conclusion: { valid: true, issue: null } }), rejects("EXECUTION_FENCED"));
  const current = (await nodeRPC(f.endpoint, session.binding, "claim", { ...identity(registered), claimRequestID: "new-payload" })).assignment!;
  assert(!("driver" in current) && !("finalize" in current) && !("start" in current) && !("action" in current) && !("wake" in current));
  assert.equal(current.jobID, "replacement-job");
  assert.deepEqual(current.payload, replacement.jobs[0]!.payload);
  assert.equal(current.roundID, first.roundID);
  assert.equal(current.roundDeadlineAt, created.deadlineAt);
  assert(current.deadlineAt <= created.deadlineAt);
});

test("T04 injected SQLite failures roll back registration, assignment and report together with their receipts", async t => {
  const f = await nodesFixture(t);
  const session = await worker(f);
  const registered = registration();
  const db = f.track(new DatabaseSync(f.databasePath));
  const fail = (kind: string) => db.exec(`CREATE TRIGGER t04_fail_receipt BEFORE INSERT ON history WHEN NEW.type='${kind}' BEGIN SELECT RAISE(ABORT,'T04 forced receipt failure'); END`);
  const recover = () => db.exec("DROP TRIGGER t04_fail_receipt");
  fail("node.registered");
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "register", registered), rejects("INTERNAL_ERROR"));
  assert.equal(f.observer.query("SELECT * FROM node_sessions").length, 0);
  assert.equal(f.observer.query("SELECT * FROM node_definitions").length, 0);
  assert.equal(f.observer.query("SELECT * FROM definition_catalog").length, 0);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type='node.registered'").length, 0);
  recover();
  await nodeRPC(f.endpoint, session.binding, "register", registered);
  const job = seedRound(f.databasePath, f.observer, f.clock.now());
  const claim = { ...identity(registered), claimRequestID: "faulted-claim" };
  fail("validation.claimed");
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "claim", claim), rejects("INTERNAL_ERROR"));
  assert.equal(row(f, job.jobID).state, "pending");
  assert.equal(row(f, job.jobID).assignment_id, null);
  assert.equal(row(f, job.jobID).assignment_epoch, 0);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type='validation.claimed'").length, 0);
  recover();
  const assignment = (await nodeRPC(f.endpoint, session.binding, "claim", claim)).assignment!;
  assert(!("driver" in assignment) && !("finalize" in assignment) && !("start" in assignment) && !("action" in assignment) && !("wake" in assignment));
  const report = { ...identity(registered), assignment, conclusion: { valid: true, issue: null } };
  fail("validation.reported");
  await assert.rejects(nodeRPC(f.endpoint, session.binding, "report", report), rejects("INTERNAL_ERROR"));
  assert.equal(row(f, job.jobID).state, "assigned");
  assert.equal(row(f, job.jobID).report_json, null);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type='validation.reported'").length, 0);
  recover();
  await nodeRPC(f.endpoint, session.binding, "report", report);
  assert.equal(row(f, job.jobID).state, "accepted");
  assert.equal(f.observer.query("SELECT * FROM history WHERE type='validation.reported'").length, 1);
});
