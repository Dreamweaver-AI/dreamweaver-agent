import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness, HarnessError, type AgentDriver, type CapacityDefinition, type Json } from "../src/index.js";
import { readNodeConfiguration } from "../src/persistence/policy-values.js";
import { agentRef, capacityRef, eventually, nodesFixture, payload, seedRound } from "./fixtures/node.js";

test("SDK pure validation preserves class receivers and the registered callbacks for Agent and Capacity", async t => {
  const f = await nodesFixture(t);
  const session = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const node = session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const validated: string[] = [];
  let businessCalls = 0;
  class Driver implements AgentDriver {
    readonly ref = agentRef;
    #input = "agent input";
    #output = "agent output";
    validateInput(value: Json): void { assert.equal(value, this.#input); validated.push(this.#input); }
    validateOutput(value: Json): void { assert.equal(value, this.#output); validated.push(this.#output); }
    advance(): never { businessCalls++; throw new Error("pure validation must not call advance"); }
  }
  class Capacity implements CapacityDefinition<null> {
    readonly ref = capacityRef;
    #input = "capacity input";
    #output = "capacity output";
    validateInput(value: Json): void { assert.equal(value, this.#input); validated.push(this.#input); }
    validateOutput(value: Json): void { assert.equal(value, this.#output); validated.push(this.#output); }
    async execute(): Promise<never> { businessCalls++; throw new Error("pure validation must not call execute"); }
    async reconcile(): Promise<never> { businessCalls++; throw new Error("pure validation must not call reconcile"); }
  }
  const driver = new Driver(), capacity = new Capacity();
  node.registerAgent(driver);
  node.registerCapacity(capacity, {
    create(): null { businessCalls++; throw new Error("pure validation must not create dependencies"); },
    dispose(): void { businessCalls++; throw new Error("pure validation must not dispose dependencies"); },
  });
  // Registration fixes function references, even when the original objects are
  // later assigned different methods. The original receiver must still survive.
  const replaced = () => { throw new Error("replacement callback must not run"); };
  driver.validateInput = replaced; driver.validateOutput = replaced;
  capacity.validateInput = replaced; capacity.validateOutput = replaced;
  const jobs = [
    { kind: "agent" as const, ref: agentRef, phase: "input" as const, value: "agent input" },
    { kind: "agent" as const, ref: agentRef, phase: "output" as const, value: "agent output" },
    { kind: "capacity" as const, ref: capacityRef, phase: "input" as const, value: "capacity input" },
    { kind: "capacity" as const, ref: capacityRef, phase: "output" as const, value: "capacity output" },
  ].map(contents => seedRound(f.databasePath, f.observer, f.clock.now(), { payload: payload(contents) }));
  await node.start();
  await eventually(() => jobs.every(job =>
    f.observer.query("SELECT state FROM validation_jobs WHERE id=?", [job.jobID])[0]?.state === "accepted") || false,
  "all class input/output validator conclusions");
  for (const job of jobs) {
    const row = f.observer.query("SELECT report_json FROM validation_jobs WHERE id=?", [job.jobID])[0]!;
    assert.deepEqual(JSON.parse(row.report_json as string), { valid: true, issue: null });
  }
  assert.deepEqual(validated.sort(), ["agent input", "agent output", "capacity input", "capacity output"]);
  assert.equal(businessCalls, 0);
});

test("SDK node assembly checks policy config JSON bytes and accepts the exact published limit", async t => {
  const f = await nodesFixture(t);
  const session = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const { maxValueBytes } = await session.getInfo();
  const ref = { id: "test.policy", version: "1" };
  const options = { nodeID: "node-a", concurrency: { runs: 1, actions: 1 } };
  // Each config has fewer UTF-16 code units than the limit. UTF-8 encoding and
  // JSON escape expansion still make the normalized JSON too large.
  for (const config of ["中".repeat(Math.floor(maxValueBytes / 3)), "\u0000".repeat(Math.ceil(maxValueBytes / 6))]) {
    assert.throws(() => session.createNode({ ...options, policies: [{ ref, config }] }), error =>
      error instanceof HarnessError && error.info.code === "LIMIT_EXCEEDED" && error.info.disposition === "rejected");
  }
  assert.equal(f.observer.query("SELECT count(*) n FROM node_sessions")[0]!.n, 0);
  const config = "x".repeat(maxValueBytes - 2); // JSON string quotes consume two bytes.
  const node = session.createNode({ ...options, policies: [{ ref, config }] });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(): never { throw new Error("pure channel"); } });
  node.registerPolicy({ ref });
  await node.start();
  const row = f.observer.query("SELECT configuration_json FROM node_sessions WHERE node_id=?", [options.nodeID])[0]!;
  const stored = readNodeConfiguration(f.observer, row.configuration_json) as { policies: { config: string }[] };
  assert.equal(stored.policies[0]!.config, config);
});
