// Trusted test deployment, outside the isolated public-SDK consumers.
import { join } from "node:path";
import { peer, emit } from "./peer.mjs";
import { startProxy } from "./network-proxy.mjs";

const role = process.argv[2];
await peer(async config => {
  if (role === "proxy") {
    const records = [];
    const proxy = await startProxy(config.target, value => { records.push(value); emit("traffic", value); });
    return { info: { endpoint: proxy.endpoint, assembly: ["fault-proxy"] }, close: () => proxy.close(),
      operations: { arm: value => proxy.arm(value), release: stage => proxy.release(stage), restore: () => proxy.restore(), sever: () => proxy.sever(), records: () => records } };
  }
  if (role === "provider") {
    const { ExternalEffectStore, startEffectServer } = await import("./external-effects.js");
    const store = new ExternalEffectStore(join(config.directory, "provider.sqlite"));
    const server = await startEffectServer(store);
    return { info: { endpoint: server.url, assembly: ["independent-effect-provider"] },
      operations: { records: () => store.records() }, close: async () => { await server.close(); store.close(); } };
  }
  if (role !== "coordinator") throw new Error("Unknown host role");
  const { startCoordinator } = await import("./runtime/harness/src/bootstrap.js");
  const { StaticAuthentication } = await import("./runtime/harness/src/message/index.js");
  const { SQLiteStore } = await import("./runtime/harness/src/persistence/index.js");
  const { NodeService } = await import("./runtime/harness/src/capacity/index.js");
  let claimBarrier;
  const originalHandle = NodeService.prototype.handle;
  NodeService.prototype.handle = function(...args) {
    const armed = claimBarrier, request = args[0];
    const result = originalHandle.apply(this, args);
    if (armed && request.method === "claim" && request.params.nodeID === armed.nodeID && request.params.actionAvailable === true) {
      void Promise.resolve(result).then(value => {
        if (claimBarrier === armed) { claimBarrier = null; emit("claim-completed", { token: armed.token, params: request.params, value }); }
      }, () => {});
    }
    return result;
  };
  const definitions = [{ kind: "agent", id: "t23.parent", versions: ["1"] },
    { kind: "agent", id: "t23.child", versions: ["1"] }, { kind: "capacity", id: "t23.effect", versions: ["1"] }];
  const operations = ["client.submit", "client.getRun", "client.getAction", "client.listActions", "client.getCommand",
    "client.getRunByRequestKey", "client.getHistory", "client.requestCancel"];
  const authentication = new StaticAuthentication([
    { token: config.client, grant: { principalID: "t23-caller", roles: ["client"], operations, definitions } },
    ...(config.admin ? [{ token: config.admin, grant: { principalID: "t23-admin", roles: ["admin"],
      managedPrincipalIDs: ["t23-caller"], definitions, operations: [...operations.filter(value => value !== "client.submit"),
        "admin.resumeRun", "admin.recheckAction", "admin.resolveAction"] } }] : []),
    ...["origin", "target"].map(name => ({ token: config[name], grant: { principalID: `t23-${name}-worker`, roles: ["worker"],
      operations: [], nodeIDs: name === "origin" ? ["t23-origin"] : ["t23-target", "t23-replacement"],
      definitions: name === "origin" ? [definitions[0]] : [...definitions.slice(1), { kind: "policy", id: "t23.target-policy", versions: ["1"] }],
      nodeOperations: ["register", "renew", "claim", "report", "unregister"] } })),
  ]);
  const databasePath = join(config.directory, "coordinator.sqlite");
  const server = await startCoordinator({ databasePath, authentication, port: config.port ?? 0,
    node: { sessionTTLms: 30000, assignmentTTLms: 10000, heartbeatMs: 300, pollMs: 25 },
    preparation: { prepareTimeoutMs: 12000, pollMs: 10 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  return { info: { endpoint: server.endpoint, assembly: ["single-coordinator", "SQLite"], databasePath },
    operations: { armClaim: value => { claimBarrier = value; return { armed: true }; }, async forge({ binding, source }) {
      const request = { protocolVersion: "harness/1", requestID: "t23-forged-result", binding, method: "reportAction",
        params: { nodeID: source.nodeID, incarnation: source.incarnation, grant: source.grant,
          actionID: source.actionID, attemptID: source.attemptID, assignmentID: source.assignmentID, phase: source.phase,
          report: { kind: "report", value: { payload: { kind: "succeeded", value: "forged" }, evidence: null, measurements: [] } } } };
      const results = [];
      for (const path of ["/v1/rpc", "/v1/node"]) {
        const response = await fetch(server.endpoint + path, { method: "POST", signal: AbortSignal.timeout(3000),
          headers: { authorization: `Bearer ${config.client}`, "content-type": "application/json" }, body: JSON.stringify(request) });
        results.push({ path, status: response.status, body: await response.json() });
      }
      return results;
    }, snapshot: () => Object.fromEntries(["domain", "commands", "runs", "actions", "frames", "facts", "frame_facts",
      "remote_run_links", "business_attempts", "business_leases", "action_reports", "action_observations", "prepare_rounds", "validation_jobs"]
      .map(table => [table, observer.query(table === "domain"
        ? "SELECT singleton,domain_id,protocol_version,coordinator_epoch FROM domain" : `SELECT * FROM ${table}`)])) },
    close: async () => { observer.close(); await server.close(); } };
});
