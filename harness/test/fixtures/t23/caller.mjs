import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { peer } from "./peer.mjs";

await peer(async config => {
  const session = await connectHarness({ endpoint: config.endpoint, tokenProvider: () => config.token });
  const methods = ["submit", "getRun", "getRunByRequestKey", "getAction", "listActions", "getCommand", "getHistory", "requestCancel"];
  return { info: { binding: session.binding, assembly: [] },
    operations: Object.fromEntries([...methods.map(method => [method, args => session.client[method](args, { timeoutMs: 4000 })]),
      ...["resumeRun", "recheckAction", "resolveAction"].map(method => [method, args => session.admin[method](args, { timeoutMs: 4000 })])]),
    close: () => session.close({ timeoutMs: 2000 }) };
});
