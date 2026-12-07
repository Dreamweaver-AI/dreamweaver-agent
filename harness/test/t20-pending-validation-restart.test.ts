import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 a persisted input validation remains claimable after a lower-limit restart", { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-pending-validation-"));
  const databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getCommand");
  const authentication = new StaticAuthentication(credentials);
  let service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 8000, maxValueBytes: 6000 }, preparation: { prepareTimeoutMs: 30000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  let worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  let client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const registered = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  registered.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await registered.start(); await registered.stop({ mode: "interrupt", timeoutMs: 1000 });
  const value = "x".repeat(4000), requestKey = "pending-validation-restart";
  const pending = client.client.submit({ requestKey, agent: agentRef, input: value, config: null }).then(() => "applied", () => "interrupted");
  const job = await eventually(() => observer.query("SELECT id,payload_json FROM validation_jobs WHERE state='pending'")[0], "persisted input validation");
  const preparation = observer.query("SELECT round_id,response_budget,fragmented_response FROM submit_preparations WHERE principal_id='alice' AND request_key=?", [requestKey])[0]!;
  assert.equal(preparation.fragmented_response, 1); assert.equal(preparation.response_budget, null);
  const fixture = new DatabaseSync(databasePath);
  try { assert.throws(() => fixture.prepare("UPDATE submit_preparations SET fragmented_response=0 WHERE principal_id='alice' AND request_key=?").run(requestKey), /immutable submit response capability/); }
  finally { fixture.close(); }
  const payload = JSON.parse(job.payload_json as string);
  assert.equal(payload.value, value); assert.equal(payload.context.request.input, value);
  await worker.close(); await client.close(); await service.close(); await pending;
  service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 1024, maxValueBytes: 128 }, preparation: { prepareTimeoutMs: 30000 } });
  worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  let validated: unknown;
  const errors: unknown[] = []; let errorCount = 0;
  const published = await client.getInfo();
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, onError(error) { errorCount++; if (errors.length < 2) errors.push(error); } });
  node.registerAgent({ ref: agentRef, validateInput(input) { validated = input; }, validateOutput() {}, advance() { return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" }; } });
  await node.start();
  const outcome = await eventually(() => {
    const row = observer.query("SELECT status,result_json FROM commands WHERE principal_id='alice' AND request_key=?", [requestKey])[0];
    return row?.status === "applied" ? row : false;
  }, "original validation completed after restart").catch(error => {
    t.diagnostic(JSON.stringify({ requestKey, jobID: job.id, originalValueBytes: Buffer.byteLength(JSON.stringify(value)),
      validationPayloadBytes: Buffer.byteLength(job.payload_json as string), maxResponseBytes: published.maxResponseBytes, errors, errorCount,
      currentJobs: observer.query("SELECT id,state,assignment_epoch FROM validation_jobs WHERE id=?", [job.id as string]) }));
    throw error;
  });
  assert.deepEqual(validated, value);
  const command = await client.client.getCommand({ requestKey });
  assert.equal(command?.status, "applied"); assert.deepEqual(command?.result, JSON.parse(outcome.result_json as string));
  assert.deepEqual(await client.client.submit({ requestKey, agent: agentRef, input: value, config: null }), command?.result);
  assert.deepEqual(observer.query("SELECT round_id,response_budget,fragmented_response FROM submit_preparations WHERE principal_id='alice' AND request_key=?", [requestKey])[0], preparation);
  assert.equal(observer.query("SELECT COUNT(*) AS n FROM runs")[0]!.n, 1);
  assert.equal(observer.query("SELECT state FROM validation_jobs WHERE id=?", [job.id as string])[0]!.state, "accepted");
  t.diagnostic(JSON.stringify({ requestKey, jobID: job.id, originalValueBytes: Buffer.byteLength(JSON.stringify(value)),
    validationPayloadBytes: Buffer.byteLength(job.payload_json as string), maxResponseBytes: published.maxResponseBytes,
    commandResult: command?.result, validatedOriginalValue: validated === value, errorCount }));
});
