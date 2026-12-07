import type { AgentDeploymentPlan, AgentNodeOptions } from "@dreamweaver_ai/agent";
import type { StaticCredential, PrincipalGrant } from "@dreamweaver_ai/agent/runtime";

// Host-private deployment helper, never imported by caller.mjs. The public plan
// produces exact version grants; no wildcard or generated-ID prefix grant.
export function credentials(plan?: AgentDeploymentPlan): StaticCredential[] {
  const exact = (defs: { kind: "agent" | "capacity" | "policy"; ref: { id: string; version: string } }[]): PrincipalGrant["definitions"] => [...new Map(defs.map(d => [`${d.kind}:${d.ref.id}:${d.ref.version}`, { kind: d.kind, id: d.ref.id, versions: [d.ref.version] }])).values()];
  const business = exact(plan?.agents.flatMap(a => a.businessDefinitions) ?? []);
  const queries: PrincipalGrant["operations"] = ["client.getRun", "client.listActions", "client.getAction", "client.getCommand", "client.getRunByRequestKey", "client.getHistory"];
  return [
    { token: "example-worker", grant: { principalID: "worker", roles: ["worker"], operations: [], definitions: exact(plan?.workerDefinitions ?? []), nodeIDs: ["agent-worker"], nodeOperations: ["register", "renew", "claim", "report", "unregister"] } },
    { token: "example-caller", grant: { principalID: "alice", roles: ["client"], operations: ["client.submit", "client.requestCancel", ...queries], definitions: business } },
    { token: "example-other", grant: { principalID: "bob", roles: ["client"], operations: ["client.submit", ...queries], definitions: business } },
    { token: "example-admin", grant: { principalID: "operator", roles: ["admin"], operations: ["admin.resolveAction", "admin.recheckAction", "admin.resumeRun", ...queries], definitions: business, managedPrincipalIDs: ["alice"] } },
  ];
}
export function provider(protocol: "openai-responses" | "anthropic-messages", baseURL?: string, fixture = false): NonNullable<AgentNodeOptions["providers"]>[string] {
  const allowInsecureHTTP = fixture === true && typeof baseURL === "string" && baseURL.startsWith("http://");
  return { protocol, revision: "1", accountIdentity: fixture ? "protocol-fixture" : process.env.MODEL_ACCOUNT_ID ?? "explicit-local-account",
    ...(baseURL ? { baseURL } : {}), ...(allowInsecureHTTP ? { allowInsecureHTTP: true } : {}), apiKey: () => fixture ? "fixture-only" : process.env[protocol === "openai-responses" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"]!,
    models: { [process.env.MODEL_NAME ?? "fixture-model"]: { features: { text: "supported", tools: "supported", image: "unsupported", streaming: "unsupported", jsonSchema: "unsupported" }, parameters: { maxOutputTokens: 256 } } } };
}
