import assert from "node:assert/strict";
import { test } from "node:test";
import { HarnessError, type ActionView, type AgentRunView, type Decision, type HarnessClient, type Json, type Page, type RunView } from "../../harness/src/index.js";
import { createAgentClient } from "../src/client/client.js";
import { AgentClientError } from "../src/contract/errors.js";
import { copy, digest, json } from "../src/contract/common.js";
import type { AgentDefinitionOptions, StrategyEnvironment } from "../src/contract/types.js";
import { defineAgent, defineTool } from "../src/definition/definitions.js";
import { createAgentNode } from "../src/definition/node.js";
import { initialize } from "../src/orchestration/initialize.js";
import { toolLoop } from "../src/orchestration/loop.js";
import type { HarnessSession } from "../../harness/src/index.js";
import { result } from "../../capacities/model/contract/validation.js";
import { decode, encode, resolveModel, type ModelBinding } from "../../capacities/model/managed.js";
import type { ModelRequest, ModelResult } from "../../capacities/model/contract/types.js";
import { provider } from "../../examples/agent/deployment.js";

const agent = { id: "example.agent", version: "1" };
const limits = { maxModelCalls: 4, maxToolCallsPerRound: 4, maxTranscriptBytes: 65536 };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedInputTokens: 0 };
const original = ' {"z": 1, "a": 2}\n';
const binding = (protocol: ModelBinding["protocol"]): ModelBinding => ({
  provider: "local", revision: "1", protocol, adapter: { id: protocol === "openai-responses" ? "dw.model.openai-responses" : "dw.model.anthropic-messages", version: "1" },
  baseURL: "https://example.test/v1", accountIdentity: "acct", name: "m",
  features: { text: "supported", tools: "supported", image: "unsupported", jsonSchema: "unsupported", streaming: "unsupported" },
  parameters: {}, providerOptions: {},
});
const emptyRequest: ModelRequest = { instructions: "", messages: [], tools: [], output: { kind: "text" }, providerState: null };
const schema = { type: "object", properties: { z: { type: "integer" }, a: { type: "integer" } }, required: ["z", "a"], additionalProperties: false };
const run = (input: Json): AgentRunView => ({ id: "r", rootID: "r", parentActionID: null, agent, input, config: null, limits: { maxDepth: 2, maxActions: 8, maxFrames: 8, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null } });
function loop(context: string[] = [], withTool = false) {
  const options: AgentDefinitionOptions = { ref: agent, instructions: "", limits, ...(context.length ? { context } : {}), ...(withTool ? { tools: [{ ref: { id: "example.echo", version: "1" }, name: "echo", description: "Echo", inputSchema: schema, outputSchema: { type: "string" }, effect: { kind: "read" }, async execute(input) { return input; } }] } : {}) };
  const env: StrategyEnvironment = { agent, manifest: null, model: { id: "dw.generated.model", version: "1" }, capabilities: Object.create(null), tools: Object.create(null), delegates: {} };
  if (context[0]) env.capabilities[context[0]] = { target: { id: "example.context", version: "1" }, contract: { id: "dw.context.messages", version: "1" }, config: null };
  if (withTool) env.tools.echo = { target: { id: "dw.generated.tool", version: "1" }, config: null };
  return toolLoop(options, env);
}
const frame = { frameID: "f" };
function fact(actionKey: string, value: unknown) { return { id: "fact", actionID: "action", actionKey, outcome: { kind: "succeeded" as const, value: json(value) } }; }
function start(driver: ReturnType<typeof loop>, input = "hello") {
  return driver.advance({ ...frame, run: run(input), continuation: { entry: "", state: null }, wake: { kind: "start" } });
}
async function advance(driver: ReturnType<typeof loop>, continuation: { entry: string; state: Json }, wake: { kind: "results"; waitID: string; facts: ReturnType<typeof fact>[] } | { kind: "timeout"; waitID: string; facts: []; pendingActionKeys: string[] }, input: Json = "hello"): Promise<Decision> {
  return driver.advance({ ...frame, run: run(input), continuation, wake });
}
function uncertain(message = "Run changed during query") {
  return new HarnessError({ code: "TRANSPORT_UNCERTAIN", message, disposition: "uncertain", details: null, retryAfterMs: null });
}
function view(patch: Partial<RunView>): RunView {
  return { id: "run-1", rootID: "run-1", parentActionID: null, revision: 1, agent, input: "hello", config: null, lifecycle: "started", continuation: { entry: "dw.agent.loop/1", state: null }, wait: null, outcome: null, cancelRequested: false, cancellation: null, blocked: null, limits: run("hello").limits, rootActionCount: 1, frameCount: 1, createdAt: 1, updatedAt: 1, completedAt: null, ...patch };
}
function harness(impl: Partial<HarnessClient>): HarnessClient {
  const unused = () => Promise.reject(new Error("unused"));
  return { submit: unused, getRun: unused, getRunByRequestKey: unused, getAction: unused, listActions: unused, requestCancel: unused, getCommand: unused, getVersion: unused, getHistory: unused, ...impl };
}
const features = { text: "supported" as const, tools: "supported" as const, image: "unsupported" as const, jsonSchema: "unsupported" as const, streaming: "unsupported" as const };

test("参数回放保留原文，旧数据和非法原文按约定处理", async () => {
  const responses = binding("openai-responses");
  const decoded = decode(responses, "ab".repeat(32), { id: "resp", status: "completed", output: [{ type: "function_call", call_id: "call_1", name: "echo", arguments: original, status: "completed" }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } } }, emptyRequest);
  assert.equal(decoded.content.find(p => p.type === "tool-call" && p.argumentsText === original)?.type, "tool-call");
  const driver = loop([], true);
  const started = await start(driver);
  assert.equal(started.kind, "dispatch");
  const called = await advance(driver, started.kind === "dispatch" ? started.continuation : { entry: "", state: null }, { kind: "results", waitID: "w", facts: [fact("model:0", copy(decoded))] });
  assert.equal(called.kind, "dispatch");
  if (called.kind !== "dispatch") return;
  assert.deepEqual(called.actions[0]?.input, { z: 1, a: 2 });
  const restored = copy(called.continuation);
  const again = await advance(driver, restored, { kind: "results", waitID: "w", facts: [fact("tool:0:0", "ok")] });
  assert.equal(again.kind, "dispatch");
  if (again.kind !== "dispatch") return;
  const replayed = encode(responses, again.actions[0]!.input as unknown as ModelRequest);
  assert.equal((replayed.input as { arguments?: string }[]).find(item => item.arguments)?.arguments, original);
  const stale = copy(called.continuation.state) as { transcript: { content: { type: string; argumentsText?: string }[] }[] };
  const part = stale.transcript.flatMap(message => message.content).find(item => item.type === "tool-call");
  delete part?.argumentsText;
  const legacy = await advance(driver, { entry: "dw.agent.loop/1", state: stale }, { kind: "results", waitID: "w", facts: [fact("tool:0:0", "ok")] });
  if (legacy.kind !== "dispatch") assert.fail("legacy continuation did not dispatch");
  const fallback = encode(responses, legacy.actions[0]!.input as unknown as ModelRequest);
  assert.equal((fallback.input as { arguments?: string }[]).find(item => item.arguments)?.arguments, '{"a":2,"z":1}');
  assert.equal(JSON.stringify(legacy.actions[0]!.input).includes("argumentsText"), false);
  assert.throws(() => result({ content: [{ type: "tool-call", id: "call_1", name: "echo", arguments: { a: 1 }, argumentsText: '{"a":2}' }], finish: "tool-calls", usage, providerState: null, responseID: null }), (error: unknown) => error instanceof HarnessError && error.info.code === "INVALID_ARGUMENT");
  assert.throws(() => result({ content: [{ type: "tool-call", id: "call_1", name: "echo", arguments: { a: 1 }, argumentsText: " {" }], finish: "tool-calls", usage, providerState: null, responseID: null }), (error: unknown) => error instanceof HarnessError && error.info.code === "INVALID_ARGUMENT");
  const unparsed = decode(responses, "ab".repeat(32), { status: "completed", output: [{ type: "function_call", call_id: "call_1", name: "echo", arguments: "{", status: "completed" }] }, emptyRequest);
  assert.equal(unparsed.finish, "incomplete");
  assert.equal(unparsed.content.some(part => part.type === "tool-call"), false);
  const messages = binding("anthropic-messages");
  const native = decode(messages, "ab".repeat(32), { id: "msg", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "call_1", name: "echo", input: { z: 1, a: 2 } }], usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, emptyRequest);
  assert.equal(native.content.some(part => part.type === "tool-call" && "argumentsText" in part), false);
  const encoded = encode(messages, { ...emptyRequest, messages: [{ role: "assistant", content: [{ type: "tool-call", id: "call_1", name: "echo", arguments: { z: 1, a: 2 } }] }] });
  assert.deepEqual((encoded.messages as { content: { input?: Json }[] }[])[0]?.content[0]?.input, { z: 1, a: 2 });
});

test("等待只重查只读 uncertain，并覆盖分页、期限、中止和零期限", async () => {
  const completed = view({ revision: 2, outcome: { kind: "succeeded", value: "done" }, completedAt: 2 });
  let submits = 0, reads = 0;
  const invokeClient = createAgentClient(harness({
    async submit() { submits++; return { runID: "run-1", acceptedAt: 1, agent }; },
    async getRun() { reads++; if (reads === 1) throw uncertain(); return completed; },
  }));
  const invoked = await invokeClient.agent(agent).invoke({ requestKey: "once", input: "hello" }, { wait: { timeoutMs: 1000, poll: { initialMs: 5, maxMs: 5 } } });
  assert.equal(invoked.kind, "completed");
  assert.equal(submits, 1);
  assert.equal(reads, 2);

  let pages = 0, reviews = 0;
  const paged = await createAgentClient(harness({
    async getRun() {
      reviews++;
      return reviews === 1 ? view({ wait: { id: "w", actionKeys: ["k"], deadlineAt: null, winner: null } }) : completed;
    },
    async listActions(): Promise<Page<ActionView>> {
      pages++;
      if (pages === 1) return { items: [{ id: "act", request: { key: "k" }, outcome: null, blocked: { code: "RECONCILIATION_REQUIRED", message: "blocked", details: null } } as ActionView], nextCursor: "next" };
      throw uncertain("page changed");
    },
  })).run("run-1").wait({ timeoutMs: 1000, poll: { initialMs: 5, maxMs: 5 } });
  assert.equal(paged.kind, "completed");
  assert.equal(pages, 2);
  assert.equal(reviews, 2);

  let nullPages = 0;
  await assert.rejects(createAgentClient(harness({
    async getRun() { return view({ wait: { id: "w", actionKeys: ["k"], deadlineAt: null, winner: null } }); },
    async listActions(): Promise<Page<ActionView>> {
      nullPages++;
      if (nullPages === 1) return { items: [{ id: "act", request: { key: "k" }, outcome: null, blocked: { code: "RECONCILIATION_REQUIRED", message: "blocked", details: null } } as ActionView], nextCursor: "next" };
      throw null;
    },
  })).run("run-1").wait({ timeoutMs: 1000, poll: { initialMs: 5, maxMs: 5 } }), (error: unknown) => error instanceof AgentClientError && error.cause === null);
  assert.equal(nullPages, 2);

  let stalled = 0;
  const timed = await createAgentClient(harness({ async getRun() { stalled++; throw uncertain(); } })).run("run-1").wait({ timeoutMs: 70, poll: { initialMs: 10, maxMs: 10 } });
  assert.equal(timed.kind, "timeout");
  assert.equal(timed.lastObserved, null);
  assert.ok(stalled > 1);

  const controller = new AbortController();
  let abortedReads = 0;
  await assert.rejects(createAgentClient(harness({ async getRun() { abortedReads++; controller.abort(); throw uncertain(); } })).run("run-1").wait({ timeoutMs: 1000, poll: { initialMs: 50, maxMs: 50 }, signal: controller.signal }), (error: unknown) => error instanceof AgentClientError && error.harness?.code === "CALL_ABORTED");
  assert.equal(abortedReads, 1);

  let rejected = 0;
  await assert.rejects(createAgentClient(harness({ async getRun() { rejected++; throw new HarnessError({ code: "NOT_FOUND", message: "missing", disposition: "rejected", details: null, retryAfterMs: null }); } })).run("run-1").wait({ timeoutMs: 1000, poll: { initialMs: 5, maxMs: 5 } }), (error: unknown) => error instanceof AgentClientError && error.cause instanceof HarnessError && error.cause.info.code === "NOT_FOUND");
  assert.equal(rejected, 1);

  let probes = 0;
  await assert.rejects(createAgentClient(harness({ async getRun() { probes++; throw uncertain(); } })).run("run-1").wait({ timeoutMs: 0 }), (error: unknown) => error instanceof AgentClientError && error.cause instanceof HarnessError && error.cause.info.disposition === "uncertain");
  assert.equal(probes, 1);
});

test("装配期拒绝未授权的 HTTP，且不解析凭证", () => {
  assert.equal(provider("openai-responses", "http://127.0.0.1:9", true).allowInsecureHTTP, true);
  assert.equal("allowInsecureHTTP" in provider("openai-responses", "http://127.0.0.1:9", false), false);
  assert.equal("allowInsecureHTTP" in provider("openai-responses", "https://example.test", true), false);
  const selection = { provider: "local", name: "m" };
  const configured = (baseURL?: string, allow?: unknown) => {
    let reads = 0;
    const local = { revision: "1", protocol: "openai-responses", ...(baseURL ? { baseURL } : {}), accountIdentity: "acct", apiKey: () => { reads += 1; return "secret"; }, models: { m: { features } }, ...(allow !== undefined ? { allowInsecureHTTP: allow } : {}) };
    return { providers: { local } as unknown as Parameters<typeof resolveModel>[1], reads: () => reads };
  };
  const https = configured();
  const secured = resolveModel(selection, https.providers);
  assert.equal(https.reads(), 0);
  assert.equal(secured.binding.baseURL.startsWith("https://"), true);
  assert.equal("allowInsecureHTTP" in secured.binding, false);
  const open = configured("https://example.test/v1");
  assert.equal(resolveModel(selection, open.providers).binding.baseURL, "https://example.test/v1");
  assert.equal(open.reads(), 0);
  const denied = configured("http://127.0.0.1:9");
  assert.throws(() => resolveModel(selection, denied.providers), (error: unknown) => error instanceof HarnessError && error.info.code === "INVALID_ARGUMENT");
  assert.equal(denied.reads(), 0);
  const allowed = configured("http://127.0.0.1:9", true);
  const insecure = resolveModel(selection, allowed.providers);
  assert.equal(allowed.reads(), 0);
  assert.equal(insecure.binding.baseURL.startsWith("http://"), true);
  assert.equal("allowInsecureHTTP" in insecure.binding, false);
  const invalid = configured("https://example.test", "yes");
  assert.throws(() => resolveModel(selection, invalid.providers), (error: unknown) => error instanceof HarnessError && error.info.code === "INVALID_ARGUMENT");
  assert.equal(invalid.reads(), 0);
});

test("循环继续点拒绝非法状态，并接受真实 context、model、tool 状态", async () => {
  const contextual = loop(["notes"]);
  const contextState = await start(contextual);
  assert.equal(contextState.kind, "dispatch");
  if (contextState.kind !== "dispatch") return;
  const afterContext = await advance(contextual, copy(contextState.continuation), { kind: "results", waitID: "w", facts: [fact("context:0:0", { messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }], sources: [] })] });
  assert.equal(afterContext.kind, "dispatch");
  if (afterContext.kind === "dispatch") assert.equal(afterContext.actions[0]?.key, "model:0");

  const model = loop();
  const modelState = await start(model);
  assert.equal(modelState.kind, "dispatch");
  if (modelState.kind !== "dispatch") return;
  const stopped = await advance(model, copy(modelState.continuation), { kind: "results", waitID: "w", facts: [fact("model:0", { content: [{ type: "text", text: "ok" }], finish: "stop", usage, providerState: null, responseID: null } satisfies ModelResult)] });
  assert.equal(stopped.kind, "complete");

  const tools = loop([], true);
  const waiting = await start(tools);
  if (waiting.kind !== "dispatch") assert.fail("model wait was not dispatched");
  const toolCall: ModelResult = { content: [{ type: "tool-call", id: "call_1", name: "echo", arguments: { z: 1, a: 2 }, argumentsText: '{"z":1,"a":2}' }], finish: "tool-calls", usage, providerState: null, responseID: null };
  const toolState = await advance(tools, waiting.continuation, { kind: "results", waitID: "w", facts: [fact("model:0", toolCall)] });
  assert.equal(toolState.kind, "dispatch");
  if (toolState.kind !== "dispatch") return;
  const resumed = await advance(tools, copy(toolState.continuation), { kind: "results", waitID: "w", facts: [fact("tool:0:0", "ok")] });
  assert.equal(resumed.kind, "dispatch");

  const broken = copy(modelState.continuation.state) as { phase: string; task?: string };
  broken.phase = "later";
  await assert.rejects(advance(model, { entry: "dw.agent.loop/1", state: broken }, { kind: "timeout", waitID: "w", facts: [], pendingActionKeys: [] }), (error: unknown) => error instanceof HarnessError && error.info.code === "INVALID_DECISION");
  const missing = copy(modelState.continuation.state) as { task?: string };
  delete missing.task;
  await assert.rejects(advance(model, { entry: "dw.agent.loop/1", state: missing }, { kind: "timeout", waitID: "w", facts: [], pendingActionKeys: [] }), (error: unknown) => error instanceof HarnessError && error.info.code === "INVALID_DECISION");

  const spaced = " hello\n";
  const spacedDriver = loop();
  spacedDriver.validateInput(spaced);
  const spacedStart = await start(spacedDriver, spaced);
  assert.equal(spacedStart.kind, "dispatch");
  if (spacedStart.kind !== "dispatch") return;
  assert.equal((spacedStart.continuation.state as { task: string }).task, spaced);
  const spacedContinued = await advance(spacedDriver, copy(spacedStart.continuation), { kind: "results", waitID: "w", facts: [fact("model:0", { content: [{ type: "text", text: "ok" }], finish: "stop", usage, providerState: null, responseID: null })] }, spaced);
  assert.equal(spacedContinued.kind, "complete");
});

test("并列 Agent 不改变未改动 Agent 的 manifest，自身变化仍拒绝继续", async () => {
  const tool = (name: string) => defineTool({ ref: { id: `example.${name}`, version: "1" }, name, description: name, inputSchema: { type: "object", additionalProperties: false }, outputSchema: { type: "string" }, effect: { kind: "read" }, async execute() { return "ok"; } });
  const declared = (id: string, names: string[]) => defineAgent({ ref: { id, version: "1" }, tools: names.map(tool), strategy: { ref: { id: `${id}.strategy`, version: "1" }, create: (env) => ({ ref: env.agent, validateInput() {}, validateOutput() {}, advance() { return { kind: "complete", remainingActions: "cancel", outcome: { kind: "succeeded", value: "ok" } }; } }) } });
  const agentA = declared("example.stable", ["echo"]);
  const agentB = declared("example.other", ["extra"]);
  const agentChanged = declared("example.stable", ["echo", "added"]);
  const session = { binding: { principalID: "alice", domainID: "domain-1" } } as HarnessSession;
  const deploy = (items: ReturnType<typeof declared>[], policies?: { id: string; config: Json }[]) => {
    const node = createAgentNode(session, { node: { nodeID: "n", concurrency: { runs: 1, actions: 1 }, ...(policies ? { policies: policies.map(policy => ({ ref: { id: policy.id, version: "1" }, config: policy.config })) } : {}) } });
    for (const policy of policies ?? []) node.registerPolicy({ ref: { id: policy.id, version: "1" }, authorize() { return true; } });
    for (const item of items) node.registerAgent(item);
    return node.prepare();
  };
  const identity = (items: ReturnType<typeof declared>[]) => deploy(items).agents.find(item => item.ref.id === "example.stable")!;
  const alone = identity([agentA]);
  const paired = identity([agentA, agentB]);
  const reversed = identity([agentB, agentA]);
  assert.equal(alone.manifestDigest, paired.manifestDigest);
  assert.equal(paired.manifestDigest, reversed.manifestDigest);
  assert.equal(json(alone.manifest) && digest(alone.manifest), digest(reversed.manifest));
  const policy = (alone.manifest as { policies: { ref: { id: string; version: string } }[] }).policies.at(-1)!.ref;
  const pairedPlan = deploy([agentA, agentB]);
  assert.equal(pairedPlan.workerDefinitions.some(item => item.kind === "policy" && item.ref.id === policy.id && item.ref.version === policy.version), true);
  assert.notEqual(identity([agentChanged]).manifestDigest, alone.manifestDigest);
  const configured = deploy([agentA], [{ id: "example.host", config: { fixed: true } }]).agents[0]!;
  const reconfigured = deploy([agentA], [{ id: "example.host", config: { fixed: false } }]).agents[0]!;
  assert.notEqual(configured.manifestDigest, reconfigured.manifestDigest);
  const stub = { ref: agentA.ref, validateInput() {}, validateOutput() {}, async advance() { return { kind: "complete" as const, remainingActions: "cancel" as const, outcome: { kind: "succeeded" as const, value: "ok" } }; } };
  const input = { frameID: "f", run: run("hello"), continuation: { entry: "", state: null }, wake: { kind: "start" as const } };
  const started = await initialize(stub, alone.manifest, []).advance(input);
  assert.equal(started.kind, "dispatch");
  if (started.kind !== "dispatch") return;
  const continued = await initialize(stub, paired.manifest, []).advance({ ...input, continuation: started.continuation, wake: { kind: "results", waitID: "w", facts: [fact("dw:init:0", digest(alone.manifest))] } });
  assert.equal(continued.kind, "complete");
  await assert.rejects(async () => { await initialize(stub, identity([agentChanged]).manifest, []).advance({ ...input, continuation: started.continuation, wake: { kind: "results", waitID: "w", facts: [fact("dw:init:0", digest(alone.manifest))] } }); }, (error: unknown) => error instanceof HarnessError && error.info.code === "INVALID_DECISION");
});

test("异步调用固定提交身份和 signal 快照", async () => {
  const request = { requestKey: "original-key", input: "hello" };
  let submitted = "";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = createAgentClient(harness({ async submit(params) { submitted = params.requestKey; await gate; return { runID: "run-1", acceptedAt: 1, agent }; } })).agent(agent).start(request);
  request.requestKey = "changed-key";
  release();
  assert.equal((await started).requestKey, "original-key");
  assert.equal(submitted, "original-key");
  const failing = { requestKey: "original-key", input: "hello" };
  const rejected = createAgentClient(harness({ async submit() { await Promise.resolve(); throw new Error("submit failed"); } })).agent(agent).start(failing);
  failing.requestKey = "changed-key";
  await assert.rejects(rejected, (error: unknown) => error instanceof AgentClientError && error.requestKey === "original-key" && error.cause instanceof Error && error.cause.message === "submit failed");
  const track = (signal: AbortSignal) => {
    let added = 0, removed = 0;
    const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => { if (type === "abort") added += 1; return add(type, listener, options); }) as AbortSignal["addEventListener"];
    signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => { if (type === "abort") removed += 1; return remove(type, listener, options); }) as AbortSignal["removeEventListener"];
    return { get added() { return added; }, get removed() { return removed; } };
  };
  const controller = new AbortController();
  const calls = track(controller.signal);
  const options: { timeoutMs: number; poll: { initialMs: number; maxMs: number }; signal?: AbortSignal } = { timeoutMs: 1000, poll: { initialMs: 20, maxMs: 20 }, signal: controller.signal };
  const aborted = createAgentClient(harness({ async getRun() { return view({ lifecycle: "started" }); } })).run("run-1").wait(options);
  options.signal = new AbortController().signal;
  controller.abort();
  await assert.rejects(aborted, (error: unknown) => error instanceof AgentClientError && error.harness?.code === "CALL_ABORTED");
  assert.equal(calls.added, 1);
  assert.equal(calls.removed, 1);
  const failedController = new AbortController();
  const failedCalls = track(failedController.signal);
  const failedOptions: typeof options = { timeoutMs: 1000, poll: { initialMs: 5, maxMs: 5 }, signal: failedController.signal };
  const failed = createAgentClient(harness({ async getRun() { throw new HarnessError({ code: "NOT_FOUND", message: "missing", disposition: "rejected", details: null, retryAfterMs: null }); } })).run("run-1").wait(failedOptions);
  failedOptions.signal = new AbortController().signal;
  await assert.rejects(failed, (error: unknown) => error instanceof AgentClientError && error.cause instanceof HarnessError && error.cause.info.code === "NOT_FOUND");
  assert.equal(failedCalls.added, failedCalls.removed);
  const doneController = new AbortController();
  const doneCalls = track(doneController.signal);
  const doneOptions: typeof options = { timeoutMs: 1000, poll: { initialMs: 5, maxMs: 5 }, signal: doneController.signal };
  const done = createAgentClient(harness({ async getRun() { return view({ outcome: { kind: "succeeded", value: "done" }, completedAt: 2 }); } })).run("run-1").wait(doneOptions);
  doneOptions.signal = new AbortController().signal;
  assert.equal((await done).kind, "completed");
  assert.equal(doneCalls.added, doneCalls.removed);
  const timedController = new AbortController();
  const timedCalls = track(timedController.signal);
  const timedOptions: typeof options = { timeoutMs: 30, poll: { initialMs: 10, maxMs: 10 }, signal: timedController.signal };
  const timed = createAgentClient(harness({ async getRun() { return view({ lifecycle: "started" }); } })).run("run-1").wait(timedOptions);
  timedOptions.signal = new AbortController().signal;
  assert.equal((await timed).kind, "timeout");
  assert.equal(timedCalls.added, timedCalls.removed);
});
