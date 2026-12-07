import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type HarnessSession } from "../../harness/src/index.js";
import { startCoordinator } from "../../harness/src/bootstrap.js";
import { StaticAuthentication } from "../../harness/src/message/index.js";
import { createAgentNode } from "../src/definition/node.js";
import { defineAgent, defineTool } from "../src/definition/definitions.js";
import type { AgentDeploymentPlan } from "../src/contract/types.js";

test("A+B 节点中断后，只部署 A 的节点可以接管原任务", { timeout: 30_000 }, async t => {
  let held = 0;
  let release!: (value: string) => void;
  const gate = new Promise<string>(resolve => { release = resolve; });
  const alpha = defineTool({ ref: { id: "example.alpha", version: "1" }, name: "alpha", description: "alpha", inputSchema: { type: "object", additionalProperties: false }, outputSchema: { type: "string" }, effect: { kind: "read" }, async execute() { held += 1; return held === 1 ? gate : "ok"; } });
  const beta = defineTool({ ref: { id: "example.beta", version: "1" }, name: "beta", description: "beta", inputSchema: { type: "object", additionalProperties: false }, outputSchema: { type: "string" }, effect: { kind: "read" }, async execute() { return "ok"; } });
  const strategy = (name: string, targetName: string) => ({ ref: { id: `example.${name}.strategy`, version: "1" }, create(env: { agent: { id: string; version: string }; tools: Record<string, { target: { id: string; version: string } }> }) {
    return { ref: env.agent, validateInput() {}, validateOutput() {}, advance(input: { wake: { kind: string } }) {
      if (input.wake.kind === "start") return { kind: "dispatch" as const, continuation: { entry: "work", state: null }, actions: [{ key: "work", kind: "capacity" as const, target: env.tools[targetName]!.target, input: {}, config: null }], wait: { all: ["work"] } };
      return { kind: "complete" as const, remainingActions: "cancel" as const, outcome: { kind: "succeeded" as const, value: "done" } };
    } };
  } });
  const agentA = defineAgent({ ref: { id: "example.alpha", version: "1" }, tools: [alpha], strategy: strategy("alpha", "alpha") });
  const agentB = defineAgent({ ref: { id: "example.beta", version: "1" }, tools: [beta], strategy: strategy("beta", "beta") });
  const binding = { binding: { principalID: "alice", domainID: "domain-1" } } as HarnessSession;
  const compile = (items: typeof agentA[]) => {
    const node = createAgentNode(binding, { node: { nodeID: "plan", concurrency: { runs: 1, actions: 1 } } });
    for (const item of items) node.registerAgent(item);
    return node.prepare();
  };
  const wide = compile([agentA, agentB]);
  const narrow = compile([agentA]);
  const manifest = (deployment: AgentDeploymentPlan) => deployment.agents.find(item => item.ref.id === agentA.ref.id)!;
  assert.equal(manifest(wide).manifestDigest, manifest(narrow).manifestDigest);
  const directory = mkdtempSync(join(tmpdir(), "dw-takeover-"));
  const authentication = new StaticAuthentication([
    { token: "worker", grant: { principalID: "worker", roles: ["worker"], operations: [], definitions: [{ kind: "agent", id: "*", versions: "*" }, { kind: "capacity", id: "*", versions: "*" }, { kind: "policy", id: "*", versions: "*" }], nodeIDs: ["node-ab", "node-a"], nodeOperations: ["register", "renew", "claim", "report", "unregister"] } },
    { token: "caller", grant: { principalID: "alice", roles: ["client"], operations: ["client.submit", "client.getRun"], definitions: [{ kind: "agent", id: "*", versions: "*" }, { kind: "capacity", id: "*", versions: "*" }, { kind: "policy", id: "*", versions: "*" }] } },
  ]);
  const coordinator = await startCoordinator({ databasePath: join(directory, "harness.sqlite"), authentication, node: { pollMs: 20, sessionTTLms: 30_000, assignmentTTLms: 5_000, heartbeatMs: 5_000 } });
  t.after(async () => { release("stopped"); await coordinator.close(); rmSync(directory, { recursive: true, force: true }); });
  const worker = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "worker" });
  const caller = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "caller" });
  t.after(async () => { await worker.close(); await caller.close(); });
  const first = createAgentNode(worker, { node: { nodeID: "node-ab", concurrency: { runs: 1, actions: 1 } } });
  first.registerAgent(agentA); first.registerAgent(agentB); await first.start();
  const submitted = await caller.client.submit({ requestKey: "takeover", agent: agentA.ref, input: "hello", config: null });
  const claimed = performance.now() + 10_000;
  while (performance.now() < claimed && held < 1) await new Promise<void>(resolve => setTimeout(resolve, 20));
  assert.equal(held, 1);
  await first.stop({ mode: "interrupt", timeoutMs: 1_000 });
  const second = createAgentNode(worker, { node: { nodeID: "node-a", concurrency: { runs: 1, actions: 1 } } });
  second.registerAgent(agentA); await second.start();
  const completed = performance.now() + 10_000;
  let outcome: { kind?: string; value?: unknown } | null = null;
  while (performance.now() < completed && !outcome) {
    outcome = (await caller.client.getRun({ runID: submitted.runID })).outcome;
    if (!outcome) await new Promise<void>(resolve => setTimeout(resolve, 20));
  }
  assert.equal(outcome?.kind, "succeeded");
  assert.equal(outcome?.value, "done");
  assert.equal(held, 2);
});
