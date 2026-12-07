import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type HarnessSession, type NodeOptions, type Ref } from "../../harness/src/index.js";
import { createHarnessNode } from "../../harness/src/capacity/node.js";
import { startCoordinator } from "../../harness/src/bootstrap.js";
import { StaticAuthentication } from "../../harness/src/message/index.js";
import { createAgentNode } from "../src/definition/node.js";
import { defineAgent, defineCapability } from "../src/definition/definitions.js";

const binding = { binding: { principalID: "alice", domainID: "domain-1" } } as HarnessSession;
function bare(id: string) {
  return defineAgent({ ref: { id, version: "1" }, strategy: { ref: { id: `${id}.strategy`, version: "1" }, create(env) {
    return { ref: env.agent, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete" as const, remainingActions: "cancel" as const, outcome: { kind: "succeeded" as const, value: id } }; } };
  } } });
}

test("相同门禁的两个 Agent 使用不同策略身份并可以启动", async () => {
  const first = bare("example.one");
  const second = bare("example.two");
  let started = false;
  const session = { binding: binding.binding, createNode(options: NodeOptions) {
    return createHarnessNode(options, { binding: binding.binding, maxValueBytes: 1_000_000, async call() { started = true; throw new Error("stop-after-construct"); } });
  } } as HarnessSession;
  const node = createAgentNode(session, { node: { nodeID: "n", concurrency: { runs: 1, actions: 1 } } });
  node.registerAgent(first); node.registerAgent(second);
  const policies = node.prepare().workerDefinitions.filter(item => item.kind === "policy").map(item => item.ref.version);
  assert.equal(policies.length, 2);
  assert.equal(new Set(policies).size, 2);
  await assert.rejects(node.start(), (error: unknown) => error instanceof Error && error.message === "stop-after-construct");
  assert.equal(started, true);
});

test("普通 Driver 不能绕过 scopeOwner", { timeout: 30_000 }, async t => {
  const seen: string[] = [];
  const notes = defineCapability({ descriptor: { ref: { id: "example.notes", version: "1" }, contract: { id: "example.notes.contract", version: "1" }, configSchema: {}, inputSchema: {}, outputSchema: {}, effect: { kind: "idempotent", guarantee: "notes" }, scope: "required" },
    implementation: { async execute(_input, ctx) { seen.push(ctx.scope?.principalID ?? "none"); return { payload: { kind: "succeeded" as const, value: { ok: true } }, evidence: null, measurements: [] }; }, async reconcile(_input, ctx) { seen.push(`reconcile:${ctx.scope?.principalID ?? "none"}`); return { payload: { kind: "settled" as const, result: { kind: "succeeded" as const, value: { ok: true } } }, evidence: null, measurements: [] }; } }, dependencies: { create: () => null } });
  const scoped = defineAgent({ ref: { id: "example.scoped", version: "1" }, capabilities: { notes: { ref: notes.descriptor.ref, contract: notes.descriptor.contract, scope: { kind: "run" } } }, strategy: { ref: { id: "example.scoped.strategy", version: "1" }, create(env) {
    return { ref: env.agent, validateInput() {}, validateOutput() {}, advance(input) {
      if (input.wake.kind === "start") return { kind: "dispatch" as const, continuation: { entry: "notes", state: null }, actions: [{ key: "notes", kind: "capacity" as const, target: env.capabilities.notes!.target, input: {}, config: null }], wait: { all: ["notes"] } };
      return { kind: "complete" as const, remainingActions: "cancel" as const, outcome: { kind: "succeeded" as const, value: "sdk" } };
    } };
  } } });
  const directory = mkdtempSync(join(tmpdir(), "dw-scope-"));
  const authentication = new StaticAuthentication([
    { token: "worker", grant: { principalID: "worker", roles: ["worker"], operations: [], definitions: [{ kind: "agent", id: "*", versions: "*" }, { kind: "capacity", id: "*", versions: "*" }, { kind: "policy", id: "*", versions: "*" }], nodeIDs: ["node-agent", "node-plain"], nodeOperations: ["register", "renew", "claim", "report", "unregister"] } },
    { token: "alice", grant: { principalID: "alice", roles: ["client"], operations: ["client.submit", "client.getRun", "client.listActions"], definitions: [{ kind: "agent", id: "*", versions: "*" }, { kind: "capacity", id: "*", versions: "*" }] } },
    { token: "bob", grant: { principalID: "bob", roles: ["client"], operations: ["client.submit", "client.getRun", "client.listActions"], definitions: [{ kind: "agent", id: "*", versions: "*" }, { kind: "capacity", id: "*", versions: "*" }] } },
  ]);
  const coordinator = await startCoordinator({ databasePath: join(directory, "harness.sqlite"), authentication, node: { pollMs: 20, sessionTTLms: 30_000, assignmentTTLms: 5_000, heartbeatMs: 5_000 } });
  t.after(async () => { await coordinator.close(); rmSync(directory, { recursive: true, force: true }); });
  const worker = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "worker" });
  const alice = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "alice" });
  const bob = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "bob" });
  t.after(async () => { await worker.close(); await alice.close(); await bob.close(); });
  const agentNode = createAgentNode(worker, { node: { nodeID: "node-agent", concurrency: { runs: 2, actions: 2 } }, capabilities: [notes], scopeOwner: "alice" });
  agentNode.registerAgent(scoped);
  const target = ((agentNode.prepare().agents[0]!.manifest as unknown as { bindings: { "capability:notes": { executionRef: Ref } } }).bindings["capability:notes"]).executionRef;
  await agentNode.start();
  const plain = worker.createNode({ nodeID: "node-plain", concurrency: { runs: 1, actions: 1 } });
  plain.registerAgent({ ref: { id: "example.plain", version: "1" }, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind === "start") return { kind: "dispatch", continuation: { entry: "done", state: null }, actions: [{ key: "notes", kind: "capacity", target, input: {}, config: null }], wait: { all: ["notes"] } };
    return { kind: "complete", remainingActions: "cancel", outcome: { kind: "succeeded", value: "plain" } };
  } });
  await plain.start();
  const waitFor = async (client: typeof alice, requestKey: string, agentRef: Ref) => {
    const submitted = await client.client.submit({ requestKey, agent: agentRef, input: {}, config: null });
    const deadline = performance.now() + 10_000;
    let view = await client.client.getRun({ runID: submitted.runID });
    while (performance.now() < deadline && !view.outcome && !view.blocked) {
      await new Promise<void>(resolve => setTimeout(resolve, 20));
      view = await client.client.getRun({ runID: submitted.runID });
    }
    return view;
  };
  const owner = await waitFor(alice, "owner", scoped.ref);
  if (owner.outcome?.kind !== "succeeded") {
    const actions = await alice.client.listActions({ runID: owner.id });
    assert.fail(JSON.stringify({ seen, blocked: owner.blocked, actions: actions.items.map(item => ({ key: item.request.key, blocked: item.blocked, outcome: item.outcome })) }));
  }
  assert.deepEqual(seen, ["alice"]);
  const sdk = await waitFor(bob, "sdk", scoped.ref);
  assert.equal(sdk.outcome, null);
  assert.ok(sdk.blocked);
  const submitted = await bob.client.submit({ requestKey: "plain", agent: { id: "example.plain", version: "1" }, input: {}, config: null });
  const deadline = performance.now() + 10_000;
  let notesAction: { blocked: { code: string } | null; outcome: unknown } | undefined;
  while (performance.now() < deadline) {
    notesAction = (await bob.client.listActions({ runID: submitted.runID })).items.find(item => item.request.key === "notes");
    if (notesAction?.blocked || notesAction?.outcome) break;
    await new Promise<void>(resolve => setTimeout(resolve, 20));
  }
  const direct = await bob.client.getRun({ runID: submitted.runID });
  assert.equal(direct.outcome, null);
  assert.equal(notesAction?.outcome ?? null, null);
  assert.equal(notesAction?.blocked?.code, "FORBIDDEN");
  assert.deepEqual(seen, ["alice"]);
});
