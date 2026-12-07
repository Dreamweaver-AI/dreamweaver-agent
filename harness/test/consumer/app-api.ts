import { createAgentApp, type AgentApp, type AgentAppOptions, type AppProviderConfiguration } from "@dreamweaver_ai/agent/app";
import * as appEntry from "@dreamweaver_ai/agent/app";
import { defineAgent, type RunHandle, type WaitResult } from "@dreamweaver_ai/agent";

export async function application(apiKey: string): Promise<void> {
  const provider: AppProviderConfiguration = { protocol: "openai-responses", accountIdentity: "test-account", apiKey, models: { "test-model": {} } };
  const agent = defineAgent({ ref: { id: "test.app", version: "1" }, model: { provider: "default", name: "test-model" } });
  const options: AgentAppOptions = { agent, providers: { default: provider } };
  const app = await createAgentApp(options);
  try {
    const target = app.client.agent(agent.ref);
    const result: WaitResult = await target.invoke({ requestKey: "business-1", input: "hello" });
    const handle: RunHandle = await target.start({ requestKey: "business-2", input: "hello" });
    await app.client.run(handle.id).get();
    void result;
  } finally { await app.close(); }
}

function standardCallsOnly(app: AgentApp): void {
  // @ts-expect-error The application owns resources; it does not define another run API.
  void app.run("hello");
  // @ts-expect-error Submissions go through AgentHandle.start.
  void app.start("hello");
  // @ts-expect-error Task identity is required by the standard calling contract.
  void app.client.agent({ id: "test.app", version: "1" }).start({ input: "hello" });
  // @ts-expect-error Business outcomes are returned in WaitResult, not a separate app error class.
  void appEntry.AgentRunError;
}
void standardCallsOnly;

// @ts-expect-error The local app does not accept arbitrary network exposure or authentication overrides.
const networkApp: AgentAppOptions = { agent: null!, host: "0.0.0.0" };
// @ts-expect-error A protocol without an implementation cannot be selected through the app API.
const unsupported: AppProviderConfiguration = { protocol: "openai-chat-completions", accountIdentity: "test", apiKey: "test", models: {} };
void networkApp; void unsupported;
