import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import assert from "node:assert/strict";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { createAgentNode, createAgentClient, defineAgent, defineTool } from "@dreamweaver_ai/agent";
import { startCoordinator, StaticAuthentication } from "@dreamweaver_ai/agent/runtime";
import { credentials } from "./deployment.js";

// Explicit opt-in. Two protocols, at most two original execute intents each.
// No retry approval is enabled. This is a tiny paid service acceptance run.
if (process.env.RUN_REAL_AGENT !== "yes" || !process.env.DeepSeek_API_KEY) throw new Error("Requires RUN_REAL_AGENT=yes and existing DeepSeek_API_KEY");
const directory = await mkdtemp(join(tmpdir(), "dw-agent-real-"));
const authentication = new StaticAuthentication(credentials());
const coordinator = await startCoordinator({ databasePath: join(directory, "harness.sqlite"), authentication });
const worker = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "example-worker" });
const caller = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "example-caller" });
let toolCalls = 0;
const echo = defineTool({ ref: { id: "acceptance.echo", version: "1" }, name: "echo", description: "Echo a short supplied string. Use once for this validation.", inputSchema: { type: "object", properties: { text: { type: "string", maxLength: 16 } }, required: ["text"], additionalProperties: false }, outputSchema: { type: "string" }, effect: { kind: "read" }, async execute(input) { toolCalls++; return (input as { text: string }).text; } });
const protocols = ["openai-responses", "anthropic-messages"] as const;
const node = createAgentNode(worker, { node: { nodeID: "agent-worker", concurrency: { runs: 1, actions: 1 } }, providers: Object.fromEntries(protocols.map(protocol => [protocol, {
  revision: "deepseek-2026-11-06", protocol, baseURL: protocol === "openai-responses" ? "https://api.deepseek.com" : "https://api.deepseek.com/anthropic", accountIdentity: "user-authorized-deepseek", apiKey: () => process.env.DeepSeek_API_KEY!,
  models: { "deepseek-flash": { features: { text: "supported", tools: "supported", image: "unsupported", jsonSchema: "unsupported", streaming: "unsupported" }, parameters: { maxOutputTokens: 256 }, providerOptions: (protocol === "openai-responses" ? { reasoning: { effort: "none" } } : { thinking: { type: "disabled" } }) as Record<string, import("@dreamweaver_ai/agent/harness").Json> } },
}])) });
for (const protocol of protocols) node.registerAgent(defineAgent({ ref: { id: `acceptance.${protocol}`, version: "1" }, model: { provider: protocol, name: "deepseek-flash" }, instructions: "For this validation call echo exactly once with text pong, then return only its returned text. Do not call it again.", tools: [echo], limits: { maxModelCalls: 2, maxToolCallsPerRound: 1 } }));
const plan = node.prepare(); authentication.replace(credentials(plan));
const evidence: unknown[] = [];
try {
  await node.start();
  for (const protocol of protocols) {
    const before = toolCalls;
    const handle = await createAgentClient(caller.client).agent({ id: `acceptance.${protocol}`, version: "1" }).start({ requestKey: `real-${protocol}-1`, input: "Call echo with pong once, then report the result.", limits: { maxExecutionsPerAction: 1, maxActions: 4, maxFrames: 6 } });
    const result = await handle.wait({ timeoutMs: 120000 });
    const actions = (await caller.client.listActions({ runID: handle.id })).items;
    evidence.push({ protocol, provider: "DeepSeek", model: "deepseek-flash", runID: handle.id, requestKey: handle.requestKey, result, toolCalls: toolCalls - before,
      modelActions: actions.filter(a => a.request.target.id === "dw.generated.model").map(a => ({ id: a.id, executionCount: a.executionCount, target: a.request.target, outcome: a.outcome, blocked: a.blocked })) });
    assert.equal(result.kind, "completed", "Real task did not complete; do not resubmit");
    if (result.kind === "completed") assert.equal(result.outcome.kind, "succeeded", "Real task failed");
    assert.equal(toolCalls - before, 1); assert.equal(actions.filter(a => a.request.target.id === "dw.generated.model").length, 2);
  }
} finally {
  await writeFile(resolve("doc/agent/real-service.json"), JSON.stringify({ testedAt: new Date().toISOString(), credentialSource: "DeepSeek_API_KEY (environment; value not recorded)", requestLimit: 4, protocols: evidence }, null, 2));
  await node.stop({ mode: "interrupt", timeoutMs: 5000 }); await caller.close(); await worker.close(); await coordinator.close();
  if (!resolve(directory).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unexpected temporary directory");
  await rm(directory, { recursive: true, force: true });
}
console.log(JSON.stringify({ realService: "DeepSeek deepseek-flash", protocols: 2, modelRequests: 4, toolCalls, evidence: "doc/agent/real-service.json" }));
