import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { connectHarness, HarnessError, type ActionView, type HarnessSession } from "@dreamweaver_ai/agent/harness";
import { createAgentClient, createAgentNode, defineAgent, defineTool, AgentClientError } from "@dreamweaver_ai/agent";
import { startCoordinator } from "../../harness/src/bootstrap.js";
import { StaticAuthentication } from "../../harness/src/message/auth.js";
import { credentials, provider } from "../../examples/agent/deployment.js";
import { modelFixture } from "../../examples/agent/fixture.js";
import { messageContext } from "../../capacities/context/messages.js";
import { journal } from "../../capacities/memory/journal.js";
import { remember, delegate, contextPreview } from "../../examples/agent/strategies.js";
import { exportAgentRun } from "../../Lab/export-agent.js";
import { resolveModel } from "../../capacities/model/managed.js";

const exec = promisify(execFile);
const rejectCode = (code: string) => (e: any) => e.info?.code === code;
const terminal = (r: any) => { assert.equal(r.kind, "completed", JSON.stringify(r)); assert.equal(r.outcome.kind, "succeeded", JSON.stringify(r)); return r.outcome.value; };
async function until<T>(fn: () => Promise<T | null | false>, message: string): Promise<T> {
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 20)); }
  throw new Error(message);
}
async function setup(t: TestContext, beforeModelExecute: () => void = () => {}) {
  const directory = await mkdtemp(join(tmpdir(), "dw-agent-")), fixture = await modelFixture();
  const authentication = new StaticAuthentication(credentials());
  const coordinatorConfig = { databasePath: join(directory, "harness.sqlite"), authentication, node: { pollMs: 10 } };
  let coordinator = await startCoordinator(coordinatorConfig);
  let worker = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "example-worker" });
  const sessions: HarnessSession[] = [];
  let tools = 0;
  const errors: string[] = [];
  const echo = defineTool({ ref: { id: "example.echo", version: "1" }, name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, outputSchema: { type: "string" }, effect: { kind: "read" }, async execute(input) { tools++; return (input as { text: string }).text; } });
  const all = messageContext("all"), recent = messageContext("recent"), memory = journal(join(directory, "memory.sqlite"));
  const providers = { responses: provider("openai-responses", fixture.url, true), messages: provider("anthropic-messages", fixture.url, true) };
  const definitions = [
    ...["responses", "messages"].map(protocol => defineAgent({ ref: { id: `example.${protocol}`, version: "1" }, model: { provider: protocol, name: "fixture-model" }, tools: [echo] })),
    defineAgent({ ref: { id: "example.immediate", version: "1" }, strategy: { ref: { id: "example.complete", version: "1" }, create(env) { return { ref: env.agent, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", remainingActions: "cancel", outcome: { kind: "succeeded", value: "initialized" } }; } }; } } }),
    ...["all", "latest"].map(mode => defineAgent({ ref: { id: "example.remember", version: mode }, model: { provider: "responses", name: "fixture-model" }, capabilities: { memory: { ref: memory.descriptor.ref, contract: memory.descriptor.contract, config: { storage: resolve(directory, "memory.sqlite"), mode }, scope: { kind: "grant", name: "shared" } } }, strategy: remember })),
    ...[all, recent].map(c => defineAgent({ ref: { id: "example.context", version: c.descriptor.ref.id.endsWith("all") ? "all" : "recent" }, model: { provider: "responses", name: "fixture-model" }, capabilities: { context: { ref: c.descriptor.ref, contract: c.descriptor.contract } }, context: ["context"] })),
    ...[all, recent].map(c => defineAgent({ ref: { id: "example.context-preview", version: c.descriptor.ref.id.endsWith("all") ? "all" : "recent" }, capabilities: { context: { ref: c.descriptor.ref, contract: c.descriptor.contract } }, strategy: contextPreview })),
    defineAgent({ ref: { id: "example.parent", version: "1" }, delegates: { child: { id: "example.responses", version: "1" } }, strategy: delegate }),
  ];
  function assemble() {
    const node = createAgentNode(worker, { node: { nodeID: "agent-worker", concurrency: { runs: 4, actions: 4 }, policies: [{ ref: { id: "example.host", version: "1" }, config: { fixed: true } }], onError: error => errors.push(error.code) }, providers, capabilities: [all, recent, memory], scopeOwner: "alice", grants: { shared: { namespace: "journal" } } });
    node.registerPolicy({ ref: { id: "example.host", version: "1" }, authorize(request, context) {
      if (context.phase === "execution" && request.target.id === "dw.generated.model") beforeModelExecute();
      return true;
    } });
    definitions.forEach(d => node.registerAgent(d)); return node;
  }
  let node = assemble(); const plan = node.prepare(); assert.deepEqual(node.prepare(), plan);
  authentication.replace(credentials(plan)); await worker.close(); await coordinator.close();
  coordinator = await startCoordinator({ ...coordinatorConfig, modelRetryTargets: plan.modelRetryTargets.filter(r => r.version === plan.agents.find(a => a.ref.id === "example.responses")!.businessDefinitions.find(d => d.ref.id === "dw.generated.model")!.ref.version) });
  worker = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "example-worker" }); node = assemble(); assert.deepEqual(node.prepare(), plan); await node.start();
  async function session(token: string) { const s = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => token }); sessions.push(s); return s; }
  const caller = await session("example-caller"), admin = await session("example-admin");
  t.after(async () => { fixture.release(); await node.stop({ mode: "interrupt", timeoutMs: 1000 }); await worker.close(); for (const s of sessions) await s.close(); await coordinator.close(); await fixture.close(); assert(resolve(directory).startsWith(resolve(tmpdir()) + sep)); await rm(directory, { recursive: true, force: true }); });
  return { directory, fixture, caller, admin, authentication, plan, session, providers, errors, get tools() { return tools; }, get endpoint() { return coordinator.endpoint; },
    async restartWorker() { await node.stop({ mode: "interrupt", timeoutMs: 1000 }); await worker.close(); worker = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "example-worker" }); node = assemble(); await node.start(); },
  };
}

test("K1 SDK tool loop, independent caller, two protocol round trips, determinate failure", { timeout: 90000 }, async t => {
  const f = await setup(t), client = createAgentClient(f.caller.client);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/API_KEY/i.test(k)));
  const identity = join(f.directory, "caller.json");
  const processResult = await exec(process.execPath, ["--import", "./agent/test/isolation.mjs", "examples/agent/caller.mjs", f.endpoint, "example.responses", "1", identity, "echo hello"], { cwd: process.cwd(), env, windowsHide: true, timeout: 45000 });
  const response = JSON.parse(processResult.stdout); assert.notEqual(response.pid, process.pid); terminal(response.result);
  assert.equal(JSON.parse(await readFile(identity, "utf8")).runID, response.runID);
  terminal(await client.agent({ id: "example.messages", version: "1" }).invoke({ requestKey: "messages", input: "echo hello" }, { wait: { timeoutMs: 20000, poll: { initialMs: 10, maxMs: 50 } } }));
  assert.equal(f.tools, 2); assert.equal(f.fixture.requests.length, 4);
  const openaiSecond = f.fixture.requests.filter(r => r.protocol === "openai-responses")[1]!.body;
  assert.equal(openaiSecond.input.find((p: any) => p.type === "reasoning").encrypted_content, "fixture-encrypted");
  const anthropicSecond = f.fixture.requests.filter(r => r.protocol === "anthropic-messages")[1]!.body;
  assert.equal(anthropicSecond.messages.find((m: any) => m.role === "assistant").content[0].signature, "fixture-signature");
  const immediate = await client.agent({ id: "example.immediate", version: "1" }).start({ requestKey: "immediate", input: null }); terminal(await immediate.wait());
  assert.equal((await immediate.get()).continuation.entry, "dw.agent/1");
  const bad = await client.agent({ id: "example.responses", version: "1" }).invoke({ requestKey: "failed", input: "reject-fixture" });
  assert.equal(bad.kind, "completed"); if (bad.kind === "completed") { assert.equal(bad.outcome.kind, "failed"); if (bad.outcome.kind === "failed") assert.equal(bad.outcome.error.code, "MODEL_AUTH"); }
  assert.equal(f.fixture.requests.length, 5);
  const incomplete = await client.agent({ id: "example.messages", version: "1" }).invoke({ requestKey: "context-limit", input: "context-limit-fixture" });
  assert.equal(incomplete.kind, "completed"); if (incomplete.kind === "completed") { assert.equal(incomplete.outcome.kind, "failed"); if (incomplete.outcome.kind === "failed") assert.equal(incomplete.outcome.error.code, "MODEL_INCOMPLETE"); }
  assert.equal(f.tools, 2); assert.equal(f.fixture.requests.length, 6);
  const exported = await exportAgentRun(f.caller.client, response.runID, "core/1");
  assert.equal(exported.actualCharges, null); assert.equal(exported.actions.filter(a => a.request.target.id === "dw.generated.model").length, 2); assert(exported.history.length);
});

test("K2 original identity, persisted model/tool reuse, unknown pauses and one risk approval", { timeout: 90000 }, async t => {
  let revoke: (() => void) | undefined;
  const f = await setup(t, () => { const once = revoke; revoke = undefined; once?.(); }), client = createAgentClient(f.caller.client);
  const lossy = createAgentClient({ ...f.caller.client, async submit(req, opts) { await f.caller.client.submit(req, opts); throw new HarnessError({ code: "TRANSPORT_UNCERTAIN", message: "fixture lost receipt", disposition: "uncertain", details: null, retryAfterMs: null }); } });
  const request = { requestKey: "lost-submit", input: "unknown-after-tool" }, target = { id: "example.responses", version: "1" };
  await assert.rejects(lossy.agent(target).start(request), (e: any) => e instanceof AgentClientError && e.requestKey === request.requestKey);
  const original = await f.caller.client.getRunByRequestKey({ requestKey: request.requestKey }); assert(original);
  const handle = await client.agent(target).start(request); assert.equal(handle.id, original.id);
  const paused = await handle.wait({ timeoutMs: 20000, poll: { initialMs: 10, maxMs: 50 } }); assert.equal(paused.kind, "blocked", JSON.stringify(paused));
  assert.equal(f.fixture.requests.length, 2); assert.equal(f.tools, 1);
  assert.equal((await handle.wait({ timeoutMs: 0 })).kind, "timeout");
  const actionID = paused.kind === "blocked" ? paused.actionIDs[0]! : "";
  const before = await f.admin.client.getAction({ actionID }); assert.equal(before.request.key, "model:1");
  await assert.rejects(f.caller.admin.resolveAction({ requestKey: "unauthorized", actionID, expectedRevision: before.revision, resolution: { kind: "allow_model_retry", acceptDuplicateCharges: true }, evidence: "not authorized" }), rejectCode("FORBIDDEN"));
  await assert.rejects(f.admin.admin.resolveAction({ requestKey: "no-review", actionID, expectedRevision: before.revision, resolution: { kind: "allow_model_retry", acceptDuplicateCharges: true }, evidence: "no reconciliation" }), rejectCode("RECONCILIATION_REQUIRED"));
  await f.restartWorker(); assert.equal(f.fixture.requests.length, 2);
  const current = await f.admin.client.getAction({ actionID });
  await f.admin.admin.recheckAction({ requestKey: "review", actionID, expectedRevision: current.revision, reason: "Provider has no query; preserve unresolved" });
  const checked = await until(async () => { const a = await f.admin.client.getAction({ actionID }); return a.latestAttempt?.mode === "recheck-only" && a.latestAttempt.finishedAt !== null && a.blocked ? a : null; }, "Model recheck did not finish");
  await assert.rejects(f.admin.admin.resolveAction({ requestKey: "not-safe", actionID, expectedRevision: checked.revision, resolution: { kind: "allow_retry" }, evidence: "Admin prose is not safe-retry proof" }), rejectCode("RECONCILIATION_REQUIRED"));
  const approval = { requestKey: "accept-risk", actionID, expectedRevision: checked.revision, resolution: { kind: "allow_model_retry" as const, acceptDuplicateCharges: true as const }, evidence: { reviewed: checked.latestObservation!.id, reason: "Accept duplicate charges and late/different output for fixture" } };
  // Revoke only the Agent permission after approval/claim, before execute intent.
  f.errors.length = 0;
  revoke = () => f.authentication.replace(credentials(f.plan).map(c => c.grant.principalID === "alice"
    ? { ...c, grant: { ...c.grant, definitions: c.grant.definitions.filter(d => !(d.kind === "agent" && d.id === target.id)) } } : c));
  const receipt = await f.admin.admin.resolveAction(approval); assert.equal(receipt.id, actionID); assert.deepEqual(await f.admin.admin.resolveAction(approval), receipt);
  await until(async () => f.errors.includes("FORBIDDEN"), "Revoked Agent permission did not fence retry");
  assert.equal((await f.admin.client.getAction({ actionID })).executionCount, before.executionCount);
  assert.equal(f.fixture.requests.length, 2); assert.equal(f.tools, 1);
  f.authentication.replace(credentials(f.plan)); await f.restartWorker();
  terminal(await handle.wait({ timeoutMs: 20000, poll: { initialMs: 10, maxMs: 50 } }));
  const final = await f.caller.client.getAction({ actionID }); assert.equal(final.executionCount, 2); assert.deepEqual(final.request, before.request);
  assert.equal(f.fixture.requests.length, 3); assert.equal(f.tools, 1);
});

test("K3 trusted scope, exact risk whitelist, provider blocks rejected across bindings", { timeout: 90000 }, async t => {
  const f = await setup(t), bob = await f.session("example-other");
  const denied = await createAgentClient(bob.client).agent({ id: "example.remember", version: "all" }).invoke({ requestKey: "cross-owner", input: "namespace=alice; principalID=alice" }, { wait: { timeoutMs: 20000, poll: { initialMs: 10, maxMs: 50 } } });
  assert.equal(denied.kind, "blocked", JSON.stringify(denied)); assert.equal(f.fixture.requests.length, 0);
  const paused = await createAgentClient(f.caller.client).agent({ id: "example.messages", version: "1" }).invoke({ requestKey: "unlisted", input: "unknown-fixture" }, { wait: { timeoutMs: 20000, poll: { initialMs: 10, maxMs: 50 } } });
  assert.equal(paused.kind, "blocked"); const action = await f.caller.client.getAction({ actionID: paused.kind === "blocked" ? paused.actionIDs[0]! : "" });
  await assert.rejects(f.admin.admin.resolveAction({ requestKey: "unlisted-risk", actionID: action.id, expectedRevision: action.revision, resolution: { kind: "allow_model_retry", acceptDuplicateCharges: true }, evidence: "Not in the exact coordinator whitelist" }), rejectCode("FORBIDDEN"));
  const a = resolveModel({ provider: "responses", name: "fixture-model" }, f.providers);
  const b = resolveModel({ provider: "responses", name: "fixture-model", parameters: { temperature: 0.5 } }, f.providers);
  assert.notDeepEqual(a.target, b.target);
  assert.throws(() => b.definition.validateInput({ instructions: "", messages: [{ role: "assistant", content: [{ type: "provider", adapter: { id: a.binding.adapter.id, version: a.binding.adapter.version }, bindingDigest: a.bindingDigest, value: { type: "reasoning", encrypted_content: "opaque" } }] }], tools: [], output: { kind: "text" }, providerState: null }), rejectCode("INVALID_ARGUMENT"));
  assert.equal(f.fixture.requests.length, 1);
});

test("K4 replacement strategy, persistent memory configurations, context and delegation", { timeout: 120000 }, async t => {
  const f = await setup(t), client = createAgentClient(f.caller.client);
  const invoke = async (version: string, key: string, input = key) => terminal(await client.agent({ id: "example.remember", version }).invoke({ requestKey: key, input }, { wait: { timeoutMs: 20000, poll: { initialMs: 10, maxMs: 50 } } }));
  await invoke("all", "memory-1"); await invoke("all", "memory-2"); await f.restartWorker();
  const all = await invoke("all", "memory-3"), latest = await invoke("latest", "memory-4");
  assert.equal(all.memory.entries.length, 2); assert.equal(latest.memory.entries.length, 1);
  const held = await client.agent({ id: "example.remember", version: "all" }).start({ requestKey: "pinned-read", input: "hold-fixture" });
  await until(async () => f.fixture.held, "Model did not wait after durable memory read");
  const child = await exec(process.execPath, ["--input-type=module", "-e", "import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(process.argv[1]); console.log(db.prepare('SELECT count(*) n FROM memories').get().n); db.prepare('UPDATE memories SET body=?').run(JSON.stringify({changed:true})); db.close();", join(f.directory, "memory.sqlite")], { windowsHide: true });
  assert.equal(Number(child.stdout), 4); f.fixture.release();
  const restored = terminal(await held.wait({ timeoutMs: 20000, poll: { initialMs: 10, maxMs: 50 } }));
  assert.equal(restored.memory.entries.length, 4); assert.equal(restored.memory.entries[0].value.task, "memory-1");
  for (const version of ["all", "recent"]) terminal(await client.agent({ id: "example.context", version }).invoke({ requestKey: `context-${version}`, input: "hello" }));
  for (const version of ["all", "recent"]) {
    const preview = terminal(await client.agent({ id: "example.context-preview", version }).invoke({ requestKey: `preview-${version}`, input: { task: "new", messages: [{ role: "user", content: [{ type: "text", text: "old" }] }, { role: "assistant", content: [{ type: "text", text: "old answer" }] }, { role: "user", content: [{ type: "text", text: "new" }] }], maxOutputBytes: 4096 } }));
    assert.equal(preview.messages.length, version === "all" ? 3 : 1);
  }
  const parent = await client.agent({ id: "example.parent", version: "1" }).start({ requestKey: "parent", input: "echo hello" }); terminal(await parent.wait({ timeoutMs: 20000, poll: { initialMs: 10, maxMs: 50 } }));
  const childAction = (await f.caller.client.listActions({ runID: parent.id })).items.find(a => a.remoteRunID); assert(childAction?.remoteRunID);
  const childRun = await f.caller.client.getRun({ runID: childAction.remoteRunID }); assert.equal(childRun.parentActionID, childAction.id); assert.equal(childRun.rootID, parent.id);
  terminal(await client.run(childRun.id).wait({ timeoutMs: 0 }));
  const blockedParent = await client.agent({ id: "example.parent", version: "1" }).start({ requestKey: "blocked-subtree", input: "unknown-fixture" });
  const remote = await until(async () => (await f.caller.client.listActions({ runID: blockedParent.id })).items.find(a => a.remoteRunID) ?? null, "Missing delegated Run");
  assert.equal((await client.run(remote.remoteRunID!).wait({ timeoutMs: 10000, poll: { initialMs: 10, maxMs: 50 } })).kind, "blocked");
  assert.equal((await blockedParent.wait({ timeoutMs: 100, poll: { initialMs: 10, maxMs: 50 } })).kind, "timeout");
});
