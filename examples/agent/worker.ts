import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { createAgentNode, defineAgent, defineTool } from "@dreamweaver_ai/agent";
import { startCoordinator, StaticAuthentication } from "@dreamweaver_ai/agent/runtime";
import { credentials, provider } from "./deployment.js";
import { modelFixture } from "./fixture.js";
import { messageContext } from "../../capacities/context/messages.js";
import { journal } from "../../capacities/memory/journal.js";
import { delegate, remember, contextPreview } from "./strategies.js";

const directory = resolve(process.env.AGENT_DATA_DIR ?? ".agent-example"); await mkdir(directory, { recursive: true });
const fixture = process.env.AGENT_FIXTURE === "1" ? await modelFixture() : null;
if (!fixture && (!process.env.MODEL_NAME || !process.env.MODEL_ACCOUNT_ID)) throw new Error("Set MODEL_NAME and nonsecret MODEL_ACCOUNT_ID, or AGENT_FIXTURE=1");
const protocol = process.env.MODEL_PROTOCOL === "anthropic-messages" ? "anthropic-messages" : "openai-responses";
const authentication = new StaticAuthentication(credentials());
const config = { databasePath: resolve(directory, "harness.sqlite"), authentication, port: Number(process.env.HARNESS_PORT ?? 4321) };
let coordinator = await startCoordinator(config);
let session = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "example-worker" });
const echo = defineTool({ ref: { id: "example.echo", version: "1" }, name: "echo", description: "Return the supplied text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, outputSchema: { type: "string" }, effect: { kind: "read" }, async execute(input) { return (input as { text: string }).text; } });
const assistant = defineAgent({ ref: { id: "example.assistant", version: "1" }, model: { provider: "model", name: process.env.MODEL_NAME ?? "fixture-model" }, instructions: "For echo tasks, call echo once and then answer briefly.", tools: [echo] });
const memory = journal(resolve(directory, "memory.sqlite")), all = messageContext("all"), recent = messageContext("recent");
function assemble() {
  const node = createAgentNode(session, { node: { nodeID: "agent-worker", concurrency: { runs: 2, actions: 4 }, reportSpool: { directory: resolve(directory, "reports"), maxBytes: 8 * 1024 * 1024 } }, scopeOwner: "alice", grants: { shared: { namespace: "example-history" } }, providers: { model: provider(protocol, fixture?.url, !!fixture) }, capabilities: [memory, all, recent] });
  node.registerAgent(assistant);
  for (const c of [all, recent]) node.registerAgent(defineAgent({ ref: { id: "example.context-preview", version: c.descriptor.ref.id.endsWith("all") ? "all" : "recent" }, capabilities: { context: { ref: c.descriptor.ref, contract: c.descriptor.contract } }, strategy: contextPreview }));
  for (const mode of ["all", "latest"] as const) node.registerAgent(defineAgent({ ref: { id: "example.remember", version: mode }, model: { provider: "model", name: process.env.MODEL_NAME ?? "fixture-model" }, capabilities: { memory: { ref: memory.descriptor.ref, contract: memory.descriptor.contract, config: { storage: resolve(directory, "memory.sqlite"), mode }, scope: { kind: "grant", name: "shared" } } }, strategy: remember }));
  node.registerAgent(defineAgent({ ref: { id: "example.parent", version: "1" }, delegates: { child: assistant.ref }, strategy: delegate }));
  return node;
}
let node = assemble(); const plan = node.prepare();
await writeFile(resolve(directory, "deployment.json"), JSON.stringify(plan, null, 2));
// Local trusted host handoff: install the reviewed exact plan, then recreate
// the coordinator with its explicit model-only risk retry whitelist.
authentication.replace(credentials(plan));
await session.close(); await coordinator.close();
coordinator = await startCoordinator({ ...config, modelRetryTargets: process.env.ALLOW_MODEL_RISK_RETRY === "1" ? plan.modelRetryTargets : [] });
session = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "example-worker" });
node = assemble(); await node.start();
console.log(JSON.stringify({ endpoint: coordinator.endpoint, fixture: !!fixture, deployment: resolve(directory, "deployment.json") }));
await new Promise<void>(resolve => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); });
await node.stop({ mode: "drain", timeoutMs: 5000 }); await session.close(); await coordinator.close(); await fixture?.close();
