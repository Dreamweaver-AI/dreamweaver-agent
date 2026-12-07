import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition, type BindingContext, type HostPolicy } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore } from "../src/persistence/index.js";
import { batch, write } from "./fixtures/storage.js";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const mode of ["create-failed", "create-expired", "create-cancel", "authorize-expired", "authorize-revoke-capacity", "authorize-revoke-policy", "execution-input-invalid", "execution-policy-reject", "execution-policy-failed", "dispose-failed"] as const) {
  test(`T09 ${mode} preserves the managed dispatch boundary`, { timeout: 15000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 10_000, assignmentTTLms: 2_000 });
    const providerDirectory = mkdtempSync(join(tmpdir(), "harness-t09-provider-"));
    const provider = new ExternalEffectStore(join(providerDirectory, "effects.sqlite"));
    const effectServer = await startEffectServer(provider);
    t.after(async () => { await effectServer.close(); provider.close(); rmSync(providerDirectory, { recursive: true, force: true }); });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
    let created: BindingContext | undefined, authorizedActionID = "", inputChecks = 0, createCalls = 0, disposeCalls = 0, executeCalls = 0, blockClaims = false;
    const diagnostics: unknown[] = [];
    const proxy = createServer((incoming, outgoing) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
        if (blockClaims && request.method === "claim") { outgoing.destroy(); return; }
        const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
        const responseText = await response.text();
        if (request.method === "diagnoseAction" || request.method === "verifyLease" && request.params.grant?.kind === "action") diagnostics.push({ method: request.method, code: request.params.code, status: response.status, response: JSON.parse(responseText) });
        outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(responseText);
      })().catch(() => outgoing.destroy());
    });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
    const address = proxy.address(); assert(address && typeof address !== "string");
    const definition: CapacityDefinition<{ marker: string }> = { ref: capacityRef, validateInput() { if (++inputChecks > 1 && mode === "execution-input-invalid") throw new Error("execution input rejected"); }, validateOutput() {}, async execute(input, context) {
      executeCalls++; assert.equal(context.deps.marker, "bound");
      const response = await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input, writer: { attemptID: context.attemptID, epoch: 0, pid: process.pid } }) });
      assert.equal(response.status, 200);
      return { payload: { kind: "succeeded", value: await response.json() as never }, evidence: null, measurements: [] };
    }, async reconcile() { throw new Error("unexpected reconcile"); } };
    const sessionA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const sessionB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const policyRef = { id: "test.policy", version: "1" };
    const policySelected = mode.startsWith("authorize-") || mode.startsWith("execution-policy-");
    const origin = sessionA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, ...(policySelected ? { policies: [{ ref: policyRef, config: null }] } : {}) });
    const target = sessionB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
    if (policySelected) {
      const policy: HostPolicy = { ref: policyRef, async authorize(_request, context) {
        if (context.phase === "execution") { if (mode.startsWith("authorize-")) blockClaims = true; authorizedActionID = context.runID; await createGate; }
        if (context.phase === "execution" && mode === "execution-policy-reject") return false;
        if (context.phase === "execution" && mode === "execution-policy-failed") throw new Error("policy failure");
        return true;
      } };
      origin.registerPolicy(policy); target.registerPolicy(policy);
    }
    target.registerCapacity(definition, { async create(context) {
      createCalls++; created = context;
      if (mode === "create-expired" || mode === "create-cancel") { blockClaims = true; await createGate; }
      if (mode === "create-failed") throw new Error("test create failure");
      return { marker: "bound" };
    }, dispose() { disposeCalls++; if (mode === "dispose-failed") throw new Error("test dispose failure"); } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
      return { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: "fixed", config: null }], wait: { all: ["one"] } };
    } });
    try {
      await target.start(); await origin.start();
      const receipt = await client.client.submit({ requestKey: `managed-${mode}`, agent: agentRef, input: "input", config: null });
      if (mode.startsWith("execution-policy-")) { releaseCreate(); await eventually(() => authorizedActionID !== "", "execution authorization reached"); }
      else if (mode === "execution-input-invalid") await eventually(() => inputChecks > 1, "execution input revalidation reached");
      else if (mode.startsWith("authorize-")) await eventually(() => authorizedActionID !== "", "execution authorization reached");
      else await eventually(() => created || false, "Capacity dependency creation reached");
      if (created) { assert.equal(created.runID, receipt.runID); assert.equal(created.phase, "execute"); }
      const actionID = created?.actionID ?? f.observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID])[0]!.id as string;
      if (mode === "create-expired" || mode === "authorize-expired") {
        const lease = f.observer.query("SELECT * FROM business_leases WHERE kind=? AND subject_id=?", ["action", actionID])[0]!;
        f.clock.advance((lease.expires_at as number) - f.clock.now());
        releaseCreate();
      } else if (mode === "authorize-revoke-capacity" || mode === "authorize-revoke-policy") {
        const credentials = nodeCredentials();
        credentials[1]!.grant.definitions = credentials[1]!.grant.definitions.filter(definition => definition.kind !== (mode === "authorize-revoke-capacity" ? "capacity" : "policy"));
        f.auth.replace(credentials);
        releaseCreate();
      } else if (mode === "create-cancel") {
        // Test-only controlled cancellation state. The formal command is T12.
        const store = new SQLiteStore(f.databasePath, { coordinatorEpoch: f.observer.query("SELECT coordinator_epoch FROM domain")[0]!.coordinator_epoch as number, clock: f.clock });
        try {
          const row = store.query("SELECT revision,snapshot_json FROM runs WHERE id=?", [receipt.runID])[0]!;
          const previous = JSON.parse(row.snapshot_json as string);
          store.commit(batch("controlled-cancel", [write("UPDATE runs SET revision=?,snapshot_json=? WHERE id=? AND revision=?", [previous.revision + 1, { json: { ...previous, revision: previous.revision + 1, cancelRequested: true } }, receipt.runID, row.revision as number])]));
        } finally { store.close(); }
        releaseCreate();
      }
      if (mode.startsWith("execution-")) await eventually(() => {
        const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0];
        return row && JSON.parse(row.snapshot_json as string).blocked || false;
      }, `execution revalidation diagnostic ${mode}`).catch(error => { throw new Error(`${error.message}; diagnostics=${JSON.stringify(diagnostics)}`); });
      else if (mode === "dispose-failed") await eventually(() => disposeCalls > 0 && provider.records().requests.length === 1, "one effect and failing disposal");
      else await new Promise(resolve => setTimeout(resolve, 250));
      const action = JSON.parse(f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [actionID])[0]!.snapshot_json as string);
      if (mode === "dispose-failed") {
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(executeCalls, 1); assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
        assert.equal(disposeCalls, 1); assert.equal(action.executionCount, 1);
      } else {
        assert.equal(executeCalls, 0); assert.equal(provider.records().requests.length, 0);
        assert.equal(action.executionCount, 0);
        if (mode.startsWith("execution-")) {
          const code = mode === "execution-input-invalid" ? "INVALID_ARGUMENT" : mode === "execution-policy-reject" ? "FORBIDDEN" : "STATE_CONFLICT";
          assert.equal(action.blocked.code, code, JSON.stringify(action.blocked));
          assert.equal(f.observer.query("SELECT * FROM history WHERE type=? AND subject_id=? AND operation_id IS NULL", ["action.diagnostic", actionID]).length, 1);
        }
      }
      if (mode.startsWith("authorize-") || mode.startsWith("execution-")) assert.equal(createCalls, 0);
      else assert(createCalls >= 1);
    } finally { releaseCreate(); blockClaims = false; }
  });
}
