// Test subprocess only. No fault control is installed by a production entry.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startCoordinator, connectHarness } from "../../src/bootstrap.js";
import { StaticAuthentication } from "../../src/message/index.js";
import { SQLiteStore, ValueStore, type CommitBatch } from "../../src/persistence/index.js";
import { AsyncReportSpool } from "../../src/capacity/report-spool-async.js";
import { NodeService } from "../../src/capacity/index.js";
import { ExternalEffectStore, startEffectServer } from "./external-effects.js";
import { agentRef, capacityRef, nodeCredentials } from "./node.js";
import type { AdvanceInput, CapacityContext, Json, Report, Reconciliation } from "../../src/contract/index.js";

type Config = { role: "provider" | "coordinator" | "node"; directory: string; endpoint?: string; provider?: string;
  at?: number; port?: number; barrier?: { kind: string; when: "before" | "after" }; nodeID?: string;
  behavior?: string; spool?: boolean; hold?: string; holdActivation?: boolean; timeoutMs?: number; prepareTimeoutMs?: number; assignmentTTLms?: number };
const config: Config = JSON.parse(process.argv[2]!);
function send(phase: string, data: object = {}) { process.send?.({ phase, pid: process.pid, at: Date.now(), ...data }); }
function boundary(phase: string, data: object): never {
  writeFileSync(join(config.directory, `boundary-${process.pid}.json`), JSON.stringify({ phase, pid: process.pid, at: Date.now(), ...data }, null, 2));
  send(phase, data);
  // Stops this event loop at the exact boundary. Only the controller can kill it.
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
const never = () => new Promise<never>(() => {});
if (config.role === "provider") {
  const store = new ExternalEffectStore(join(config.directory, "provider.sqlite"));
  const server = await startEffectServer(store);
  send("ready", { endpoint: server.url });
} else if (config.role === "coordinator") {
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getAction", "client.getRunByRequestKey", "client.getCommand", "client.requestCancel", "client.getHistory", "client.listActions");
  credentials[1]!.grant.nodeIDs = "*";
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], managedPrincipalIDs: ["alice"],
    operations: ["admin.recheckAction", "admin.resolveAction", "client.getAction"], definitions: [{ kind: "agent", id: agentRef.id }, { kind: "capacity", id: capacityRef.id }] } });
  let now = config.at ?? 1000;
  let claimBarrier: { token: string; nodeID: string } | undefined;
  process.on("message", (message: any) => {
    if (message.kind === "clock") { now = message.at; send("clock", { now }); }
    if (message.kind === "arm-claim") claimBarrier = { token: message.token, nodeID: message.nodeID };
  });
  if (config.holdActivation) {
    let activate!: () => void;
    const gate = new Promise<void>(resolve => { activate = resolve; });
    process.on("message", (message: any) => { if (message.kind === "activate") activate(); });
    const resume = ValueStore.prototype.resumeUnboundRetirements;
    ValueStore.prototype.resumeUnboundRetirements = async function(...args: Parameters<ValueStore["resumeUnboundRetirements"]>) {
      const result = await resume.apply(this, args);
      send("activation-paused");
      await gate;
      return result;
    };
  }
  if (config.barrier) {
    const original = SQLiteStore.prototype.commit;
    SQLiteStore.prototype.commit = function(batch: CommitBatch) {
      const hit = batch.kind === config.barrier!.kind && (batch.kind !== "validation.claimed" || !!(batch.result as any)?.assignment?.jobID);
      if (hit && config.barrier!.when === "before") boundary("boundary", { kind: batch.kind, when: "before", operationID: batch.operationID, subjectID: batch.subjectID });
      const receipt = original.call(this, batch);
      if (hit) boundary("boundary", { kind: batch.kind, when: "after", operationID: batch.operationID, subjectID: batch.subjectID, receipt });
      return receipt;
    };
  }
  const handle = NodeService.prototype.handle;
  NodeService.prototype.handle = function(...args: Parameters<NodeService["handle"]>) {
    // Only a claim started after arming can acknowledge this scheduling barrier.
    const armed = claimBarrier;
    let result: ReturnType<NodeService["handle"]>;
    try { result = handle.apply(this, args); }
    catch (error: any) { send("node-rejected", { method: args[0].method, code: error.info?.code, message: error.info?.message }); throw error; }
    void Promise.resolve(result).catch((error: any) => send("node-rejected", { method: args[0].method, code: error.info?.code, message: error.info?.message }));
    if (["verifyLease", "renewLease"].includes(args[0].method)) {
      void Promise.resolve(result).then(value => send("lease-verified", { method: args[0].method, params: args[0].params, value }), () => {});
    }
    const request = args[0];
    if (armed && request.method === "claim" && request.params.nodeID === armed.nodeID && request.params.actionAvailable === true) {
      void Promise.resolve(result).then(value => {
        if (claimBarrier === armed) {
          claimBarrier = undefined;
          send(armed.token, { params: request.params, value });
        }
      }, () => {});
    }
    return result;
  };
  const server = await startCoordinator({ databasePath: join(config.directory, "coordinator.sqlite"), authentication: new StaticAuthentication(credentials),
    ...(config.port ? { port: config.port } : {}),
    preparation: { prepareTimeoutMs: config.prepareTimeoutMs ?? 20_000, pollMs: 2 },
    node: { clock: { now: () => now }, sessionTTLms: 120_000, assignmentTTLms: config.assignmentTTLms ?? 20_000, heartbeatMs: 100, pollMs: 3 } });
  send("ready", { endpoint: server.endpoint });
} else {
  const session = await connectHarness({ endpoint: config.endpoint!, tokenProvider: () => "worker-token" });
  let finish!: () => void;
  const gate = new Promise<void>(r => { finish = r; });
  process.on("message", (message: any) => { if (message.kind === "finish") finish(); });
  if (config.hold === "spooled") {
    const save = AsyncReportSpool.prototype.save;
    AsyncReportSpool.prototype.save = async function(...args: Parameters<AsyncReportSpool["save"]>) {
      await save.apply(this, args);
      boundary("spooled", { key: args[0], actionID: args[1].actionID, attemptID: args[1].attemptID, runID: args[1].runID });
    };
  }
  if (config.spool) {
    const remove = AsyncReportSpool.prototype.remove;
    AsyncReportSpool.prototype.remove = async function(key: string) {
      await remove.call(this, key);
      send("spool-removed", { key, remainingActionIDs: await this.actionIDs() });
    };
  }
  const node = session.createNode({ nodeID: config.nodeID ?? "node-a", concurrency: { runs: 2, actions: 1 },
    ...(config.spool ? { reportSpool: { directory: join(config.directory, "spool"), maxBytes: 2_000_000 } } : {}),
    onError(error) { send("node-error", { code: error.code, disposition: error.disposition, message: error.message }); } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, async advance(input: AdvanceInput) {
    send("driver", { input });
    if (config.hold === "driver") await gate;
    if (config.behavior === "complete" || input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
    return { kind: "dispatch", continuation: { entry: "after-effect", state: { fixed: "v1" } },
      actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "once", config: { fixed: "v1" } }],
      wait: { all: ["effect"], timeoutMs: config.timeoutMs ?? null } };
  } });
  const identity = (context: CapacityContext) => ({ runID: context.runID, actionID: context.actionID, attemptID: context.attemptID, attemptNumber: context.attemptNumber });
  const records = async () => (await (await fetch(`${config.provider}/records`)).json()) as { requests: any[]; effects: any[] };
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
    send("execute", identity(context));
    const key = config.behavior === "opaque" ? `${context.actionID}:${context.attemptID}` : context.actionID;
    const response = await fetch(`${config.provider}/effects`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, value: input, writer: { attemptID: context.attemptID, epoch: context.attemptNumber, pid: process.pid } }) });
    if (!response.ok) throw new Error("provider rejected");
    const receipt = await response.json() as Json;
    send("effect", { ...identity(context), receipt });
    if (config.hold === "effect") await gate;
    if (config.behavior === "throw-after-effect") throw new Error("Fixture response lost after provider effect");
    return { payload: { kind: "succeeded", value: "effect-result" }, evidence: { receipt }, measurements: [{ name: "calls", value: 1, unit: "count" }] };
  }, async reconcile(_input, context): Promise<Report<Reconciliation>> {
    send("reconcile", identity(context));
    if (config.hold === "reconcile") await gate;
    if (config.behavior === "opaque") return { payload: { kind: "unresolved", reason: { code: "OPAQUE_EFFECT", message: "External effect cannot be established by this capability", details: null } }, evidence: null, measurements: [] };
    if (config.behavior === "retryable") return { payload: { kind: "retryable" }, evidence: { providerDeduplication: context.actionID }, measurements: [] };
    const found = (await records()).effects.find(effect => effect.key === context.actionID || effect.key.startsWith(`${context.actionID}:`));
    return found ? { payload: { kind: "settled", result: { kind: "succeeded", value: "effect-result" } }, evidence: { receipt: found }, measurements: [] }
      : { payload: { kind: "unresolved", reason: { code: "NO_EXTERNAL_PROOF", message: "Absence is not safe retry evidence", details: null } }, evidence: { query: "not-found" }, measurements: [] };
  } }, { create() { return {}; } });
  await node.start();
  send("ready");
}
