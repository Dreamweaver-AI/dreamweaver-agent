import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { connectHarness, HarnessError, type AppliedPolicy, type Json } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import type { NodeRPCMap, NodeRPCResponse } from "../src/contract/index.js";
import { StaticAuthentication } from "../src/message/index.js";
import { NODE_PROTOCOL_CAPABILITY, NODE_PROTOCOL_HEADER } from "../src/message/node-protocol-version.js";
import { SQLiteStore } from "../src/persistence/index.js";

const maxValueBytes = 256;
const maxPayloadBytes = 16_384;
const agent = { id: "test.agent", version: "1" };
const policy = { id: "test.policy", version: "1" };
const secondPolicy = { id: "test.second-policy", version: "1" };
const bytes = (value: Json) => Buffer.byteLength(JSON.stringify(value), "utf8");

function boundary(prefix: string): string {
  const value = prefix + "a".repeat(maxValueBytes - bytes(prefix));
  assert.equal(bytes(value), maxValueBytes);
  assert.equal(bytes(value + "a"), maxValueBytes + 1);
  return value;
}

const values = [
  { name: "ASCII", value: boundary("") },
  { name: "UTF-8 Chinese", value: boundary("中文".repeat(20)) },
  { name: "JSON escapes", value: boundary("\n\"\\\u0001".repeat(10)) },
];

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "harness-node-config-limits-"));
  const databasePath = join(directory, "harness.sqlite");
  const authentication = new StaticAuthentication([{ token: "worker-token", grant: {
    principalID: "worker", roles: ["worker"], operations: [], nodeIDs: "*",
    nodeOperations: ["register", "renew", "claim", "report", "unregister"],
    definitions: [{ kind: "agent", id: agent.id }, { kind: "policy", id: "*" }],
  } }]);
  let service = await startCoordinator({ databasePath, authentication, limits: { maxValueBytes, maxPayloadBytes } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  t.after(async () => {
    await session.close(); observer.close(); await service.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert(basename(directory).startsWith("harness-node-config-limits-"));
    rmSync(directory, { recursive: true, force: true });
  });
  return { get service() { return service; }, observer, session,
    async restart(valueLimit: number) {
      await service.close();
      service = await startCoordinator({ databasePath, authentication, limits: { maxValueBytes: valueLimit, maxPayloadBytes } });
    },
  };
}

function counts(store: SQLiteStore) {
  return Object.fromEntries(["definition_catalog", "node_sessions", "node_definitions", "history"]
    .map(table => [table, store.query(`SELECT count(*) n FROM ${table}`)[0]!.n]));
}

function selected(config: Json): AppliedPolicy[] { return [{ ref: { ...policy }, config }]; }

function register(nodeID: string, policies: AppliedPolicy[]): NodeRPCMap["register"]["params"] {
  return { nodeID, incarnation: randomUUID(), concurrency: { runs: 1, actions: 1 }, policies,
    definitions: [{ kind: "agent", ref: agent }, ...policies.map(item => ({ kind: "policy" as const, ref: item.ref }))] };
}

function localNode(f: Awaited<ReturnType<typeof fixture>>, nodeID: string, policies: AppliedPolicy[]) {
  const node = f.session.createNode({ nodeID, concurrency: { runs: 1, actions: 1 }, policies });
  node.registerAgent({ ref: agent, validateInput() {}, validateOutput() {}, advance() { throw new Error("No business work belongs in this test"); } });
  for (const item of policies) node.registerPolicy({ ref: item.ref });
  return node;
}

async function rawRegister(f: Awaited<ReturnType<typeof fixture>>, params: NodeRPCMap["register"]["params"]) {
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: randomUUID(), binding: f.session.binding, method: "register", params });
  assert(Buffer.byteLength(body, "utf8") < maxPayloadBytes, "The enclosing request must remain below its separate payload limit");
  const response = await fetch(`${f.service.endpoint}/v1/node`, { method: "POST", headers: {
    "content-type": "application/json", authorization: "Bearer worker-token", [NODE_PROTOCOL_HEADER]: NODE_PROTOCOL_CAPABILITY,
  }, body });
  assert.equal(response.status, 200);
  return await response.json() as NodeRPCResponse<"register">;
}

function configuration(store: SQLiteStore, nodeID: string): NodeRPCMap["register"]["params"] {
  const row = store.query("SELECT configuration_json FROM node_sessions WHERE node_id=?", [nodeID])[0];
  assert(row, `Expected an accepted registration for ${nodeID}`);
  return JSON.parse(row.configuration_json as string) as NodeRPCMap["register"]["params"];
}

test("SDK createNode rejects a policy config one byte above maxValueBytes before any registration", async t => {
  const f = await fixture(t);
  for (const [index, entry] of values.entries()) {
    const before = counts(f.observer);
    assert.throws(() => f.session.createNode({ nodeID: `sdk-over-${index}`, concurrency: { runs: 1, actions: 1 },
      policies: selected(entry.value + "a") }), error => error instanceof HarnessError
        && error.info.code === "LIMIT_EXCEEDED" && error.info.disposition === "rejected", entry.name);
    assert.deepEqual(counts(f.observer), before, `${entry.name}: rejected local assembly must not register definitions, sessions or receipts`);
  }
});

test("raw node registration cannot bypass the per-value policy config limit or persist a rejected request", async t => {
  const f = await fixture(t);
  for (const [index, entry] of values.entries()) {
    const before = counts(f.observer);
    const result = await rawRegister(f, register(`raw-over-${index}`, selected(entry.value + "a")));
    assert.equal(result.ok, false, entry.name);
    if (result.ok) assert.fail(`${entry.name}: oversized registration was accepted`);
    assert.equal(result.error.code, "LIMIT_EXCEEDED", entry.name);
    assert.equal(result.error.disposition, "rejected", entry.name);
    assert.deepEqual(counts(f.observer), before, `${entry.name}: rejection must precede every persistent registration write`);
  }
});

test("SDK and raw registration accept the exact UTF-8 JSON byte boundary for each policy config", async t => {
  const f = await fixture(t);
  assert(values[1]!.value.length < maxValueBytes, "Chinese must be counted as UTF-8 bytes rather than UTF-16 characters");
  assert(values[2]!.value.length < maxValueBytes, "JSON escapes must count their serialized bytes");
  for (const [index, entry] of values.entries()) {
    const sdkID = `sdk-boundary-${index}`;
    const node = localNode(f, sdkID, selected(entry.value));
    await node.start();
    assert.deepEqual(configuration(f.observer, sdkID).policies, selected(entry.value), entry.name);
    assert.equal(bytes(configuration(f.observer, sdkID).policies[0]!.config), maxValueBytes);
    await node.stop({ mode: "interrupt", timeoutMs: 1_000 });

    const rawID = `raw-boundary-${index}`;
    const result = await rawRegister(f, register(rawID, selected(entry.value)));
    assert.equal(result.ok, true, entry.name);
    assert.deepEqual(configuration(f.observer, rawID).policies, selected(entry.value), entry.name);
  }
});

test("maxValueBytes applies to each policy config rather than their aggregate or registration metadata", async t => {
  const f = await fixture(t);
  const policies: AppliedPolicy[] = [{ ref: policy, config: values[0]!.value }, { ref: secondPolicy, config: values[1]!.value }];
  assert(policies.every(item => bytes(item.config) <= maxValueBytes));
  assert(policies.reduce((total, item) => total + bytes(item.config), 0) > maxValueBytes);
  const node = localNode(f, "sdk-aggregate", policies);
  await node.start();
  assert.deepEqual(configuration(f.observer, "sdk-aggregate").policies, policies);
  await node.stop({ mode: "interrupt", timeoutMs: 1_000 });
  const result = await rawRegister(f, register("raw-aggregate", policies));
  assert.equal(result.ok, true);
  assert.deepEqual(configuration(f.observer, "raw-aggregate").policies, policies);
});

test("validated policy configs are copied before callers mutate their original input", async t => {
  const f = await fixture(t);
  const config = { label: "original 中文", nested: { values: ["kept", "\n\"\\"] } };
  const expected = structuredClone(config);
  const policies = selected(config);
  const node = localNode(f, "sdk-copied", policies);
  config.label = "x".repeat(maxValueBytes + 1);
  config.nested.values.push("changed before start");
  policies[0]!.config = "replacement must not reach the node";
  await node.start();
  assert.deepEqual(configuration(f.observer, "sdk-copied").policies, selected(expected));
  config.nested.values[0] = "changed after acceptance";
  assert.deepEqual(configuration(f.observer, "sdk-copied").policies, selected(expected));
  await node.stop({ mode: "interrupt", timeoutMs: 1_000 });
});

test("lowering maxValueBytes preserves an accepted registration replay while rejecting a new oversized registration", async t => {
  const f = await fixture(t);
  const params = register("raw-before-lower-limit", selected(values[0]!.value));
  const accepted = await rawRegister(f, params);
  assert.equal(accepted.ok, true);
  if (!accepted.ok) assert.fail("The original registration must be accepted before the limit changes");
  const before = counts(f.observer);

  await f.restart(maxValueBytes / 2);
  assert(accepted.result.expiresAt > Date.now(), "The original session must remain valid across the coordinator restart");
  const replay = await rawRegister(f, params);
  assert.equal(replay.ok, true);
  if (!replay.ok) assert.fail("A lower admission limit cannot erase an accepted registration receipt");
  assert.deepEqual(replay.result, accepted.result);
  assert.deepEqual(counts(f.observer), before, "Replaying the original registration must not append another receipt or registration");

  const fresh = await rawRegister(f, { ...params, nodeID: "raw-after-lower-limit", incarnation: randomUUID() });
  assert.equal(fresh.ok, false);
  if (fresh.ok) assert.fail("A new incarnation must obey the current value limit");
  assert.equal(fresh.error.code, "LIMIT_EXCEEDED");
  assert.equal(fresh.error.disposition, "rejected");
  assert.deepEqual(counts(f.observer), before, "The new rejected request must not create catalog, session, definition or history rows");
});
