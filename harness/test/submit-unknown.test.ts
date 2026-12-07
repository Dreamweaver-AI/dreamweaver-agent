import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore, type CommitBatch } from "../src/persistence/index.js";
import { harnessError } from "../src/contract/index.js";
import { ManualClock } from "./fixtures/control.js";
import { agentRef, eventually, nodeCredentials } from "./fixtures/node.js";

for (const when of ["before", "after"] as const) test(`T05 ${when}-COMMIT unknown cannot be guessed as rejected`, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-submit-unknown-"));
  const databasePath = join(directory, "domain.sqlite");
  const clock = new ManualClock(1_000);
  const entries = nodeCredentials();
  entries[0]!.grant.operations = ["client.submit", "client.getCommand", "client.getRunByRequestKey"];
  const authentication = new StaticAuthentication(entries);
  const options = { databasePath, authentication, node: { clock, sessionTTLms: 1_000, assignmentTTLms: 100, heartbeatMs: 100, pollMs: 1 }, preparation: { prepareTimeoutMs: 500, pollMs: 1 } };
  let server = await startCoordinator(options);
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const worker = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" });
  let replacement: Awaited<ReturnType<typeof connectHarness>> | undefined;
  t.after(async () => { t.mock.restoreAll(); await replacement?.close(); await worker.close(); await client.close(); observer.close(); await server.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { throw new Error("must not advance"); } });
  await node.start();
  const originalCommit = SQLiteStore.prototype.commit;
  const originalAuthority = SQLiteStore.prototype.assertAuthority;
  const originalExec = DatabaseSync.prototype.exec;
  let fired = false;
  let holdAppliedRetry = when === "before", heldAppliedRetries = 0, appliedAttempts = 0, originalOperationID = "", unknownStore: SQLiteStore | undefined;
  let authorityChecks = 0;
  t.mock.method(SQLiteStore.prototype, "assertAuthority", function(this: SQLiteStore) {
    if (fired) authorityChecks++;
    return originalAuthority.call(this);
  });
  t.mock.method(SQLiteStore.prototype, "commit", function(this: SQLiteStore, batch: CommitBatch) {
    if (batch.kind === "submit.applied") appliedAttempts++;
    // An absent applied receipt leaves the already registered submit pending.
    // Hold only its later admission attempts so this case fixes the legal
    // deadline-wins order instead of relying on the whole store staying frozen.
    if (fired && holdAppliedRetry && batch.kind === "submit.applied") {
      heldAppliedRetries++;
      throw harnessError("REVISION_CONFLICT", "test barrier holds applied retry before its original preparation deadline");
    }
    if (batch.kind !== "submit.applied" || fired) return originalCommit.call(this, batch);
    fired = true; originalOperationID = batch.operationID; unknownStore = this;
    DatabaseSync.prototype.exec = function(this: DatabaseSync, sql: string) {
      if (sql === "COMMIT" && when === "before") throw new Error("injected pre-commit uncertainty");
      const result = originalExec.call(this, sql);
      if (sql === "COMMIT" && when === "after") throw new Error("injected lost commit acknowledgement");
      return result;
    };
    try { return originalCommit.call(this, batch); }
    finally { DatabaseSync.prototype.exec = originalExec; }
  });
  const request = { requestKey: "unknown", agent: agentRef, input: "input", config: null };
  const oldEpoch = observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number;
  const submitting = client.client.submit(request, { timeoutMs: 2_000 });
  await assert.rejects(submitting, (error: unknown) => error instanceof HarnessError && error.info.disposition === "uncertain");
  assert.equal(fired, true);
  await eventually(() => unknownStore?.requiresRecovery === false, "original non-Core commit is resolved after its connection is fenced");
  const prep = observer.query("SELECT p.round_id,r.deadline_at FROM submit_preparations p JOIN prepare_rounds r ON r.id=p.round_id WHERE p.principal_id='alice' AND p.request_key=?", [request.requestKey])[0]!;
  if (when === "before") {
    await eventually(() => heldAppliedRetries > 0, "explicit barrier holds a later applied attempt");
    assert.equal(observer.getCommit(originalOperationID), null);
    assert.equal(observer.query("SELECT * FROM runs").length, 0);
    clock.advance((prep.deadline_at as number) - clock.now() - 1);
    assert.equal((await client.client.getCommand({ requestKey: request.requestKey }))?.status, "pending");
    assert.equal(observer.query("SELECT * FROM history WHERE type='submit.rejected'").length, 0);
  }
  await node.stop({ mode: "interrupt", timeoutMs: 500 });
  // Node shutdown and this synchronous clock step precede releasing the
  // admission barrier. The next scan must use the original expired round.
  clock.advance(when === "before" ? 1 : 1_000);
  holdAppliedRetry = false;
  authorityChecks = 0;
  await eventually(() => authorityChecks > 0, "post-deadline scanner authority check");
  await eventually(() => observer.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]?.status === (when === "before" ? "rejected" : "applied"), "durable result follows the original preparation deadline");
  const status = observer.query("SELECT status FROM commands WHERE request_key=?", [request.requestKey])[0]!.status;
  assert.equal(status, when === "before" ? "rejected" : "applied");
  assert.equal(observer.query("SELECT * FROM runs").length, when === "before" ? 0 : 1);
  if (when === "before") {
    const command = await client.client.getCommand({ requestKey: request.requestKey });
    assert.equal(command?.error?.code, "VERSION_UNAVAILABLE");
    const attempts = appliedAttempts;
    await assert.rejects(client.client.submit(request), (error: unknown) => error instanceof HarnessError && error.info.code === "VERSION_UNAVAILABLE" && error.info.disposition === "rejected");
    assert.equal(appliedAttempts, attempts);
    assert.equal(observer.getCommit(originalOperationID), null);
    assert.equal(observer.query("SELECT * FROM history WHERE type='submit.applied'").length, 0);
    assert.equal(observer.query("SELECT * FROM runs").length, 0);
    assert.equal(observer.query("SELECT round_id FROM submit_preparations WHERE principal_id='alice' AND request_key=?", [request.requestKey])[0]!.round_id, prep.round_id);
  } else {
    assert.equal(observer.getCommit(originalOperationID)?.kind, "submit.applied");
    assert.equal(observer.query("SELECT * FROM history WHERE type='submit.applied'").length, 1);
  }
  t.diagnostic(JSON.stringify({ boundary: when, originalOperationID, oldEpoch, recoveredEpoch: unknownStore!.coordinatorEpoch,
    roundID: prep.round_id, deadlineAt: prep.deadline_at, now: clock.now(), status, heldAppliedRetries, runs: observer.query("SELECT id FROM runs").map(row => row.id) }));
  t.mock.restoreAll();
  await server.close();
  server = await startCoordinator(options);
  replacement = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" });
  const command = await replacement.client.getCommand({ requestKey: request.requestKey });
  if (when === "after") {
    assert.equal(command?.status, "applied");
    const run = await replacement.client.getRunByRequestKey({ requestKey: request.requestKey });
    assert.equal(run?.id, (command?.result as { runID: string }).runID);
    assert.deepEqual(await replacement.client.submit(request), command!.result);
    assert.equal(observer.query("SELECT * FROM runs").length, 1);
  } else {
    assert.equal(command?.status, "rejected");
    assert.equal(command?.error?.code, "VERSION_UNAVAILABLE");
    assert.equal(observer.query("SELECT * FROM runs").length, 0);
    await assert.rejects(replacement.client.submit(request), (error: unknown) => error instanceof HarnessError && error.info.code === "VERSION_UNAVAILABLE" && error.info.disposition === "rejected");
    assert.equal(observer.getCommit(originalOperationID), null);
  }
});
