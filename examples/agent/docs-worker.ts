import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { createAgentNode } from "@dreamweaver_ai/agent";
import { startCoordinator, StaticAuthentication } from "@dreamweaver_ai/agent/runtime";
import { credentials } from "./deployment.js";
import { documentationAgent } from "./docs.js";

export async function startDocsWorker(options: { directory?: string; port?: number } = {}) {
  if (!process.env.DeepSeek_API_KEY) throw new Error("Requires the existing DeepSeek_API_KEY environment variable");
  const directory = resolve(options.directory ?? ".artifacts/agent-docs");
  await mkdir(directory, { recursive: true });
  const authentication = new StaticAuthentication(credentials());
  const limits = { maxDepth: 1, maxActions: 8, maxFrames: 8, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: 60000 };
  const coordinator = await startCoordinator({ databasePath: resolve(directory, "harness.sqlite"), host: "127.0.0.1", port: options.port ?? 4322, authentication, limits: { defaultLimits: limits }, maxRunLimits: limits });
  const session = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "example-worker" });
  const node = createAgentNode(session, {
    node: { nodeID: "agent-worker", concurrency: { runs: 1, actions: 2 }, reportSpool: { directory: resolve(directory, "reports"), maxBytes: 8 * 1024 * 1024 } },
    providers: { deepseek: {
      protocol: "openai-responses", revision: "deepseek-docs-1", baseURL: "https://api.deepseek.com", accountIdentity: "user-authorized-deepseek", apiKey: () => process.env.DeepSeek_API_KEY!,
      models: { "deepseek-flash": { features: { text: "supported", tools: "supported", image: "unsupported", jsonSchema: "unsupported", streaming: "unsupported" }, parameters: { maxOutputTokens: 1024 }, providerOptions: { reasoning: { effort: "none" } } } },
    } },
  });
  const close = async () => { await node.stop({ mode: "interrupt", timeoutMs: 5000 }); await session.close(); await coordinator.close(); };
  try {
    node.registerAgent(documentationAgent);
    const plan = node.prepare(); authentication.replace(credentials(plan));
    await writeFile(resolve(directory, "deployment.json"), JSON.stringify(plan, null, 2));
    await node.start();
    return { endpoint: coordinator.endpoint, directory, close };
  } catch (error) { await close(); throw error; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const worker = await startDocsWorker();
  console.log(JSON.stringify({ endpoint: worker.endpoint, agent: documentationAgent.ref, directory: worker.directory }));
  try { await new Promise<void>(done => { process.once("SIGINT", done); process.once("SIGTERM", done); }); }
  finally { await worker.close(); }
}
