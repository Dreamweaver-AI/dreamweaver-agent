// Trusted repository deployment code. These private imports are NOT consumer SDK exports.
import { startCoordinator } from "../../../dist/harness/src/bootstrap.js";
import { StaticAuthentication } from "../../../dist/harness/src/message/index.js";

export function coordinator(databasePath, tokens, host, port) {
  const definitions = [{ kind: "agent", id: "t21.text-agent", versions: ["1"] },
    { kind: "capacity", id: "t21.process-text", versions: ["1", "2"] }];
  const queries = ["client.getRun", "client.getRunByRequestKey", "client.getAction", "client.listActions", "client.getCommand", "client.getHistory", "client.getVersion"];
  return startCoordinator({ databasePath, host, port,
    authentication: new StaticAuthentication([
      { token: tokens.caller, grant: { principalID: "t21-caller", roles: ["client"],
        operations: [...queries, "client.submit", "client.requestCancel"], definitions } },
      { token: tokens.worker, grant: { principalID: "t21-worker", roles: ["worker"], operations: [],
        definitions: [...definitions, { kind: "policy", id: "t21.text-policy", versions: ["1"] }],
        nodeIDs: ["t21-worker"], nodeOperations: ["register", "renew", "claim", "report", "unregister"] } },
      { token: tokens.admin, grant: { principalID: "t21-admin", roles: ["admin"],
        operations: [...queries, "admin.recheckAction", "admin.resolveAction", "admin.adoptVersion"],
        definitions, managedPrincipalIDs: ["t21-caller"], domainVersion: true } },
      { token: tokens.outsider, grant: { principalID: "t21-outsider", roles: ["client"], operations: queries, definitions } },
    ]),
    node: { sessionTTLms: 15_000, assignmentTTLms: 5000, heartbeatMs: 500, pollMs: 50 },
  });
}
