import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { connectHarness } from "../src/index.js";
import { startCoordinator } from "../src/bootstrap.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { readNodeConfiguration } from "../src/persistence/policy-values.js";
import { retireNodePolicies } from "../src/persistence/policy-values.js";
import { NodeService } from "../src/capacity/coordinator.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("large fixed policy configs share registration source through preparation, execution, queries and reopen", { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-policy-source-")), databasePath = join(directory, "db.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory");
  const policyRefs = ["one", "two"].map(id => ({ id: `test.policy.${id}`, version: "1" }));
  for (const entry of credentials) entry.grant.definitions.push(...policyRefs.map(ref => ({ kind: "policy" as const, id: ref.id })));
  const authentication = new StaticAuthentication(credentials), options = { databasePath, authentication, limits: { maxValueBytes: 100000, maxFrameBytes: 200000, maxResponseBytes: 8192 }, node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } };
  let service = await startCoordinator(options), observer = new SQLiteStore(databasePath, { readOnly: true });
  let worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" }), client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const configs = policyRefs.map((_, i) => ({ label: String(i), text: String(i).repeat(30000) })), policies = policyRefs.map((ref, i) => ({ ref, config: configs[i]! }));
  const errors: string[] = [], phases: string[] = []; let executions = 0;
  const release = setWholeJsonLimitForTest(65536);
  t.after(async () => { release(); await worker.close(); await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies, onError: error => { errors.push(`${error.code}:${error.message}`); } });
  for (const [i, ref] of policyRefs.entries()) node.registerPolicy({ ref, rewrite(request, context) { assert.deepEqual(context.config, configs[i]); phases.push("rewrite"); return request; },
    authorize(_request, context) { assert.deepEqual(context.config, configs[i]); phases.push(context.phase); return true; } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { executions++; return { payload: { kind: "succeeded", value: "done" }, evidence: { saved: true }, measurements: [] }; } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) { return input.wake.kind === "start" ? { kind: "dispatch", continuation: { entry: "next", state: null },
    actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } } : { kind: "complete", outcome: { kind: "succeeded", value: "complete" }, remainingActions: "cancel" }; } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "policy-source", agent: agentRef, input: null, config: null });
  await eventually(() => { const row = observer.query("SELECT business_terminal FROM runs WHERE id=?", [receipt.runID])[0]; return row?.business_terminal === 1; }, "policy Run completion")
    .catch(error => { t.diagnostic(JSON.stringify({ errors, phases, work: observer.query("SELECT kind,stage FROM work_items"), jobs: observer.query("SELECT state,payload_json,report_json FROM validation_jobs"), run: observer.query("SELECT snapshot_json FROM runs") })); throw error; });
  const actionID = observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID])[0]!.id as string;
  assert.equal(executions, 1); assert(phases.includes("rewrite")); assert(phases.includes("admission")); assert(phases.includes("execution"));
  assert.deepEqual((await client.client.getAction({ actionID })).request.policies, policies);
  const registration = observer.query("SELECT configuration_json FROM node_sessions WHERE node_id='node-a'")[0]!;
  assert.deepEqual((readNodeConfiguration(observer, registration.configuration_json) as any).policies, policies);
  assert.equal(observer.query("SELECT count(*) n FROM value_manifests WHERE id LIKE 'node-policies:%' AND state='published'")[0]!.n, 1);
  assert.equal(observer.query("SELECT count(*) n FROM node_policy_staging")[0]!.n, 0);
  for (const [table, column] of [["node_sessions", "configuration_json"], ["dispatch_preparations", "policies_json"], ["actions", "request_json"], ["actions", "snapshot_json"], ["validation_jobs", "payload_json"], ["history", "request_json"], ["history", "result_json"]]) {
    const row = observer.query(`SELECT max(length(CAST(${column} AS BLOB))) size FROM ${table}`)[0]!;
    assert((row.size as number) < 16384, `${table}.${column} duplicated policy configs: ${row.size}`);
  }
  await worker.close(); await client.close(); observer.close(); await service.close();
  service = await startCoordinator({ ...options, limits: { ...options.limits, maxValueBytes: 1024 } }); observer = new SQLiteStore(databasePath, { readOnly: true });
  worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" }); client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  assert.deepEqual((await client.client.getAction({ actionID })).request.policies, policies);
  const history = await client.client.getHistory({ subject: { kind: "action", actionID } });
  const accepted = history.items.find(item => item.type === "action.accepted")!;
  assert.deepEqual((accepted.data as any).request.policies, policies);
  assert.equal(executions, 1); assert.deepEqual(errors, []);
});

test("policy registration preserves concurrent identity, rejects different content and retires failed staging", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-policy-stage-")), store = new SQLiteStore(join(directory, "db.sqlite"));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const service = new NodeService(store, {}, undefined, 100000);
  const policy = { id: "test.policy", version: "1" }, params = { nodeID: "node-a", incarnation: "incarnation-a", definitions: [{ kind: "agent" as const, ref: agentRef }, { kind: "policy" as const, ref: policy }], concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policy, config: { value: "a".repeat(18000) } }] };
  const request = { protocolVersion: "harness/1" as const, requestID: "register", binding: { domainID: store.domainID, principalID: "worker" }, method: "register" as const, params };
  const [first, replay] = await Promise.all([service.handle(request, "worker"), service.handle(request, "worker")]);
  assert.deepEqual(replay, first);
  await assert.rejects(Promise.resolve(service.handle({ ...request, params: { ...params, policies: [{ ref: policy, config: "changed" }] } }, "worker")), (error: any) => error.info?.code === "REQUEST_CONFLICT");
  await retireNodePolicies(store);
  assert.equal(store.query("SELECT count(*) n FROM node_policy_staging")[0]!.n, 0);
  assert.equal(store.query("SELECT count(*) n FROM value_manifests WHERE id LIKE 'node-policies:%'")[0]!.n, 1);
  const original = store.commit.bind(store); let injected = false;
  store.commit = batch => { if (batch.kind === "node.registered" && batch.subjectID === "node-b" && !injected) { injected = true; throw new Error("registration publication failed"); } return original(batch); };
  const second = { ...request, params: { ...params, nodeID: "node-b", incarnation: "incarnation-b" } };
  await assert.rejects(Promise.resolve(service.handle(second, "worker")), /registration publication failed/);
  assert.equal(store.query("SELECT count(*) n FROM node_sessions WHERE node_id='node-b'")[0]!.n, 0);
  await retireNodePolicies(store);
  assert.equal(store.query("SELECT count(*) n FROM node_policy_staging")[0]!.n, 0);
  assert.equal(store.query("SELECT count(*) n FROM value_manifests WHERE id LIKE 'node-policies:%'")[0]!.n, 1);
  await service.handle(second, "worker");
  assert.equal(store.query("SELECT count(*) n FROM value_manifests WHERE id LIKE 'node-policies:%' AND state='published'")[0]!.n, 2);
  const encoded = store.query("SELECT configuration_json FROM node_sessions WHERE node_id='node-b'")[0]!.configuration_json as string;
  const damaged = JSON.parse(encoded); damaged.policySource.value.id = "missing-policy-source";
  assert.throws(() => readNodeConfiguration(store, damaged));
  const db = new DatabaseSync(join(directory, "db.sqlite"));
  try {
    db.exec("DROP TRIGGER value_chunk_no_update");
    const valueID = JSON.parse(encoded).policySource.value.id;
    const row = db.prepare("SELECT payload_blob FROM value_chunks WHERE value_id=? AND offset_bytes=0").get(valueID)!;
    const bytes = Buffer.from(row.payload_blob as Uint8Array); bytes[0] = bytes[0]! ^ 1;
    db.prepare("UPDATE value_chunks SET payload_blob=? WHERE value_id=? AND offset_bytes=0").run(bytes, valueID);
  } finally { db.close(); }
  assert.throws(() => readNodeConfiguration(store, encoded));
});
