import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { connectHarness, HarnessError, type AgentDriver, type Json } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { harnessError } from "../src/contract/index.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { agentRef, eventually, nodeCredentials, rejects } from "./fixtures/node.js";

const ref2 = { ...agentRef, version: "2" };
const request = (requestKey: string) => ({ requestKey, agent: agentRef, input: { content: "hello" }, config: { mode: "strict" } });
function driver(ref = agentRef, validateInput: AgentDriver["validateInput"] = () => {}): AgentDriver {
  return { ref, validateInput, validateOutput() {}, advance() { throw new Error("T05 must not execute agents"); } };
}
async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "harness-t05-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const entries = nodeCredentials();
  entries[0]!.grant.operations = ["session.getInfo", "client.submit", "client.getRun", "client.getCommand", "client.getRunByRequestKey", "client.getVersion"];
  entries.push({ token: "bob-token", grant: { ...entries[0]!.grant, principalID: "bob" } });
  const auth = new StaticAuthentication(entries);
  const clock = new ManualClock(1_000);
  const node = { clock, sessionTTLms: 1_000, assignmentTTLms: 100, heartbeatMs: 100, pollMs: 1 };
  const preparation = { prepareTimeoutMs: 500, retryAfterMs: 30, pollMs: 1 };
  let service = await startCoordinator({ databasePath, authentication: auth, node, preparation });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const resources: { close(): unknown | Promise<unknown> }[] = [];
  t.after(async () => { for (const resource of resources.reverse()) await resource.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  return { databasePath, clock, auth, observer,
    get endpoint() { return service.endpoint; },
    track<T extends { close(): unknown | Promise<unknown> }>(resource: T): T { resources.push(resource); return resource; },
    async session(token = "alice-token") { const s = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => token }); resources.push(s); return s; },
    async restart() { await service.close(); service = await startCoordinator({ databasePath, authentication: auth, node, preparation }); },
    async takeover() { const old = service; service = await startCoordinator({ databasePath, authentication: auth, node, preparation }); resources.push(old); },
  };
}
async function startNode(f: Awaited<ReturnType<typeof fixture>>, drivers: AgentDriver[] = [driver()]) {
  const worker = await f.session("worker-token");
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  for (const definition of drivers) node.registerAgent(definition);
  await node.start();
  return node;
}
function command(f: Awaited<ReturnType<typeof fixture>>, key: string) {
  return f.observer.query("SELECT * FROM commands WHERE principal_id='alice' AND request_key=?", [key])[0];
}

test("T05 real SDK submit executes fixed validator, atomically accepts and replays the durable receipt", async t => {
  const f = await fixture(t); const seen: Json[] = [];
  // Hold the later T06 start transaction at its write boundary so this test
  // continues to observe the acceptance stage independently of scheduling.
  const db = f.track(new DatabaseSync(f.databasePath));
  db.exec("CREATE TRIGGER t05_start_barrier BEFORE INSERT ON frames BEGIN SELECT RAISE(ABORT,'acceptance stage barrier'); END");
  await startNode(f, [driver(agentRef, input => { seen.push(structuredClone(input)); })]);
  const client = await f.session();
  const submitted = request("valid");
  const [first, parallel] = await Promise.all([client.client.submit(submitted), client.client.submit(submitted)]);
  assert.deepEqual(parallel, first);
  assert.deepEqual(await client.client.submit(submitted), first);
  assert.deepEqual(seen, [submitted.input]);
  const run = await client.client.getRun({ runID: first.runID });
  assert.deepEqual(await client.client.getRunByRequestKey({ requestKey: submitted.requestKey }), run);
  assert.deepEqual(run.agent, agentRef); assert.deepEqual(run.input, submitted.input); assert.deepEqual(run.config, submitted.config);
  assert.equal(run.rootID, run.id); assert.equal(run.parentActionID, null); assert.equal(run.frameCount, 0); assert.equal(run.lifecycle, null);
  db.exec("DROP TRIGGER t05_start_barrier");
  assert.deepEqual((await client.client.getCommand({ requestKey: submitted.requestKey }))?.result, first);
  assert.equal(f.observer.query("SELECT * FROM runs").length, 1);
  assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=?", ["run.accepted", first.runID]).length, 1);
  await assert.rejects(client.client.submit({ ...submitted, input: "different" }), rejects("REQUEST_CONFLICT"));
  const bob = await f.session("bob-token");
  const other = await bob.client.submit(submitted);
  assert.notEqual(other.runID, first.runID);
  assert.equal(f.observer.query("SELECT * FROM runs").length, 2);
});

test("T05 invalid input and unknown version reject without creating a Run", async t => {
  const f = await fixture(t); let validations = 0;
  await startNode(f, [driver(agentRef, () => { validations++; throw new Error("input rejected"); })]);
  const client = await f.session();
  const invalid = request("invalid");
  await assert.rejects(client.client.submit(invalid), rejects("INVALID_ARGUMENT"));
  assert.equal(validations, 1);
  const rejected = await client.client.getCommand({ requestKey: invalid.requestKey });
  assert.equal(rejected?.status, "rejected"); assert.equal(rejected?.error?.code, "INVALID_ARGUMENT");
  await assert.rejects(client.client.submit(invalid), rejects("INVALID_ARGUMENT"));
  assert.equal(validations, 1);
  await assert.rejects(client.client.submit({ ...request("unknown"), agent: { ...agentRef, version: "missing" } }), rejects("VERSION_UNAVAILABLE"));
  assert.equal(f.observer.query("SELECT * FROM runs").length, 0);
});

test("T05 pending submission survives caller abort and coordinator restart using the original deadline", async t => {
  const f = await fixture(t);
  const firstNode = await startNode(f); await firstNode.stop({ mode: "interrupt", timeoutMs: 500 });
  const client = await f.session(); const controller = new AbortController();
  const pending = client.client.submit(request("recovery"), { signal: controller.signal });
  const failed = assert.rejects(pending, (error: unknown) => error instanceof HarnessError && error.info.disposition === "uncertain");
  await eventually(() => command(f, "recovery")?.status === "pending" || false, "durable pending command");
  const round = f.observer.query("SELECT * FROM prepare_rounds")[0]!;
  assert.equal(f.observer.query("SELECT * FROM runs").length, 0);
  controller.abort(); await failed;
  f.clock.advance(25); await f.restart();
  const after = f.observer.query("SELECT * FROM prepare_rounds")[0]!;
  assert.equal(after.id, round.id); assert.equal(after.deadline_at, round.deadline_at);
  let validations = 0; await startNode(f, [driver(agentRef, () => { validations++; })]);
  const reconnect = await f.session();
  const applied = await eventually(() => command(f, "recovery")?.status === "applied" || false, "recovered submit");
  assert(applied); assert.equal(validations, 1);
  const result = await reconnect.client.submit(request("recovery"));
  assert.equal((await reconnect.client.getRunByRequestKey({ requestKey: "recovery" }))?.id, result.runID);
  assert.equal(f.observer.query("SELECT * FROM runs").length, 1);
});

test("T05 preparation deadline rejects durably and never creates a Run after the node returns", async t => {
  const f = await fixture(t); const node = await startNode(f); await node.stop({ mode: "interrupt", timeoutMs: 500 });
  const client = await f.session(); const controller = new AbortController();
  const pending = client.client.submit(request("expires"), { signal: controller.signal });
  const failed = assert.rejects(pending, (error: unknown) => error instanceof HarnessError && error.info.disposition === "uncertain");
  await eventually(() => command(f, "expires")?.status === "pending" || false, "pending expiration");
  const deadline = f.observer.query("SELECT deadline_at FROM prepare_rounds")[0]!.deadline_at as number;
  controller.abort(); await failed;
  f.clock.advance(deadline - f.clock.now());
  await eventually(() => command(f, "expires")?.status === "rejected" || false, "deadline rejection");
  const view = await client.client.getCommand({ requestKey: "expires" });
  assert.equal(view?.error?.code, "VERSION_UNAVAILABLE"); assert.equal(view?.error?.retryAfterMs, 30);
  assert.equal((view?.error?.details as { deadlineAt: number }).deadlineAt, deadline);
  await startNode(f);
  await assert.rejects(client.client.submit(request("expires")), rejects("VERSION_UNAVAILABLE"));
  assert.equal(f.observer.query("SELECT * FROM runs").length, 0);
});

test("T05 default pointer changes require real revalidation within the original preparation round", async t => {
  const f = await fixture(t); const db = f.track(new DatabaseSync(f.databasePath));
  const checked: string[] = [];
  await startNode(f, [driver(agentRef, () => { checked.push("1"); db.prepare("UPDATE version_pointers SET version='2',revision=revision+1 WHERE kind='agent' AND id=?").run(agentRef.id); }),
    driver(ref2, () => { checked.push("2"); })]);
  db.prepare("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES ('agent',?,'1',1,'null',?)").run(agentRef.id, f.clock.now());
  const client = await f.session();
  const submitted = { ...request("pointer"), agent: { id: agentRef.id } };
  const receipt = await client.client.submit(submitted);
  assert.deepEqual(checked, ["1", "2"]); assert.deepEqual(receipt.agent, ref2);
  const rounds = f.observer.query("SELECT * FROM prepare_rounds"); assert.equal(rounds.length, 1);
  assert.equal(rounds[0]!.deadline_at, 1_500);
  db.prepare("UPDATE version_pointers SET version='1',revision=revision+1 WHERE kind='agent' AND id=?").run(agentRef.id);
  assert.deepEqual(await client.client.submit(submitted), receipt);
  assert.deepEqual(checked, ["1", "2"]);
});


test("T05 authorization is checked before replay and denied calls do not reserve another principal's key", async t => {
  const f = await fixture(t); const node = await startNode(f);
  const client = await f.session(); const submitted = request("authorization");
  const receipt = await client.client.submit(submitted);
  const entries = nodeCredentials();
  entries[0]!.grant.operations = ["session.getInfo", "client.getRun", "client.getCommand", "client.getRunByRequestKey"];
  f.auth.replace(entries);
  await assert.rejects(client.client.submit(submitted), rejects("FORBIDDEN"));
  await assert.rejects(client.client.submit(request("denied-key")), rejects("FORBIDDEN"));
  assert.equal(command(f, "denied-key"), undefined);
  entries[0]!.grant.operations.push("client.submit"); f.auth.replace(entries);
  await node.stop({ mode: "interrupt", timeoutMs: 500 });
  assert.deepEqual(await client.client.submit(submitted), receipt);
});

test("T05 a key already occupied by a different command cannot be reused for submit", async t => {
  const f = await fixture(t); await startNode(f);
  const db = f.track(new DatabaseSync(f.databasePath));
  db.prepare("INSERT INTO commands(principal_id,request_key,operation,request_json,fingerprint,status,result_json,error_json,created_at,updated_at) VALUES ('alice','occupied','cancel',?,'fixture','pending',NULL,NULL,1000,1000)")
    .run(JSON.stringify({ requestKey: "occupied", runID: "old-run", reason: null }));
  const client = await f.session();
  await assert.rejects(client.client.submit(request("occupied")), rejects("REQUEST_CONFLICT"));
  assert.equal(f.observer.query("SELECT * FROM runs").length, 0);
});

test("T05 acceptance write failures roll back command, Run, work item and history as one transaction", { timeout: 15_000 }, async t => {
  const f = await fixture(t); await startNode(f); const client = await f.session();
  const db = f.track(new DatabaseSync(f.databasePath));
  const faults = [
    "BEFORE UPDATE OF status ON commands WHEN NEW.status='applied'",
    "BEFORE INSERT ON runs",
    "BEFORE INSERT ON work_items WHEN NEW.kind='run'",
    "BEFORE INSERT ON history WHEN NEW.type='submit.applied'",
    "BEFORE INSERT ON history WHEN NEW.type='run.accepted'",
  ];
  for (const [index, fault] of faults.entries()) {
    db.exec(`CREATE TRIGGER t05_fault ${fault} BEGIN SELECT RAISE(ABORT,'forced failure'); END`);
    const key = `fault-${index}`;
    const pending = client.client.submit(request(key));
    await eventually(() => {
      const prep = f.observer.query("SELECT round_id FROM submit_preparations WHERE principal_id='alice' AND request_key=?", [key])[0];
      return prep && f.observer.query("SELECT state FROM validation_jobs WHERE round_id=?", [prep.round_id as string])[0]?.state === "accepted" || false;
    }, `validation accepted for ${key}`);
    assert.equal(command(f, key)?.status, "pending");
    assert.equal(f.observer.query("SELECT * FROM runs").length, index);
    assert.equal(f.observer.query("SELECT * FROM work_items WHERE kind='run'").length, index);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type='submit.applied'").length, index);
    assert.equal(f.observer.query("SELECT * FROM history WHERE type='run.accepted'").length, index);
    db.exec("DROP TRIGGER t05_fault");
    const receipt = await pending;
    assert.equal((await client.client.getRun({ runID: receipt.runID })).id, receipt.runID);
  }
});


test("T05 an invalid conclusion for the old default cannot reject a newly selected version", async t => {
  const f = await fixture(t); const db = f.track(new DatabaseSync(f.databasePath)); const checked: string[] = [];
  await startNode(f, [driver(agentRef, () => {
    checked.push("1");
    db.prepare("UPDATE version_pointers SET version='2',revision=revision+1 WHERE kind='agent' AND id=?").run(agentRef.id);
    throw new Error("old version rejects");
  }), driver(ref2, () => { checked.push("2"); })]);
  db.prepare("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES ('agent',?,'1',1,'null',?)").run(agentRef.id, f.clock.now());
  const client = await f.session();
  const receipt = await client.client.submit({ ...request("invalid-old-default"), agent: { id: agentRef.id } });
  assert.deepEqual(checked, ["1", "2"]);
  assert.deepEqual(receipt.agent, ref2);
  assert.equal((await client.client.getCommand({ requestKey: "invalid-old-default" }))?.status, "applied");
});



test("T05 querying pending or rejected default-version commands requires access to their fixed candidate", async t => {
  const f = await fixture(t); const node = await startNode(f); await node.stop({ mode: "interrupt", timeoutMs: 500 });
  const db = f.track(new DatabaseSync(f.databasePath));
  db.prepare("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES ('agent',?,'1',1,'null',?)").run(agentRef.id, f.clock.now());
  const client = await f.session(); const controller = new AbortController();
  const pending = client.client.submit({ ...request("candidate-access"), agent: { id: agentRef.id } }, { signal: controller.signal });
  const failed = assert.rejects(pending, (error: unknown) => error instanceof HarnessError && error.info.disposition === "uncertain");
  await eventually(() => command(f, "candidate-access")?.status === "pending" || false, "candidate command");
  controller.abort(); await failed;
  const entries = nodeCredentials();
  entries[0]!.grant.operations = ["session.getInfo", "client.submit", "client.getCommand", "client.getRunByRequestKey"];
  entries[0]!.grant.definitions = [{ kind: "agent", id: agentRef.id, versions: ["2"] }];
  f.auth.replace(entries);
  for (const read of [() => client.client.getCommand({ requestKey: "candidate-access" }), () => client.client.getRunByRequestKey({ requestKey: "candidate-access" })]) {
    await assert.rejects(read(), rejects("FORBIDDEN"));
  }
  f.clock.advance(500);
  await eventually(() => command(f, "candidate-access")?.status === "rejected" || false, "candidate rejection");
  await assert.rejects(client.client.getCommand({ requestKey: "candidate-access" }), rejects("FORBIDDEN"));
  await assert.rejects(client.client.getRunByRequestKey({ requestKey: "candidate-access" }), rejects("FORBIDDEN"));
});

test("T05 an oversized request for an unauthorized default version cannot reserve a command key", async t => {
  const f = await fixture(t); await startNode(f);
  const db = f.track(new DatabaseSync(f.databasePath));
  db.prepare("INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES ('agent',?,'1',1,'null',?)").run(agentRef.id, f.clock.now());
  const entries = nodeCredentials();
  entries[0]!.grant.operations = ["session.getInfo", "client.submit", "client.getCommand"];
  entries[0]!.grant.definitions = [{ kind: "agent", id: agentRef.id, versions: ["2"] }];
  f.auth.replace(entries);
  const client = await f.session();
  await assert.rejects(client.client.submit({ ...request("unauthorized-oversized"), agent: { id: agentRef.id }, input: "x".repeat(262_145) }), rejects("FORBIDDEN"));
  assert.equal(command(f, "unauthorized-oversized"), undefined);
  assert.equal(f.observer.query("SELECT * FROM runs").length, 0);
});



test("T05 uncertain authority reads cannot claim a pending submit was rejected, while takeover fences the old endpoint", async t => {
  const f = await fixture(t); const node = await startNode(f); await node.stop({ mode: "interrupt", timeoutMs: 500 });
  const client = await f.session(); const controller = new AbortController(); const submitted = request("authority-read");
  const pending = client.client.submit(submitted, { signal: controller.signal });
  const failed = assert.rejects(pending, (error: unknown) => error instanceof HarnessError && error.info.disposition === "uncertain");
  await eventually(() => command(f, submitted.requestKey)?.status === "pending" || false, "authority test pending");
  controller.abort(); await failed;
  const original = SQLiteStore.prototype.assertAuthority;
  t.after(() => { SQLiteStore.prototype.assertAuthority = original; });
  SQLiteStore.prototype.assertAuthority = function () {
    throw harnessError("INTERNAL_ERROR", "injected authority read failure");
  };
  await assert.rejects(client.client.submit(submitted), (error: unknown) => error instanceof HarnessError && error.info.code === "INTERNAL_ERROR" && error.info.disposition === "uncertain");
  assert.equal(command(f, submitted.requestKey)?.status, "pending");
  SQLiteStore.prototype.assertAuthority = original;
  await f.takeover();
  await assert.rejects(client.client.submit(submitted), rejects("EXECUTION_FENCED"));
  assert.equal(command(f, submitted.requestKey)?.status, "pending");
});
