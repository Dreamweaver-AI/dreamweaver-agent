import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type HostPolicy, type PolicyContext, type PreparedActionRequest } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

const childRef = { id: "test.child", version: "1" };
const policyRef = { id: "test.policy", version: "1" };

for (const mode of ["fixed-deny", "allowed", "node-deny", "cancel-await", "expiry-await", "revoke-await"] as const) {
  test(`T13 ${mode} reauthorizes the fixed Agent Action before child business execution`, { timeout: 20_000 }, async t => {
    const f = await nodesFixture(t, undefined, { sessionTTLms: 20_000, assignmentTTLms: 5_000 });
    const credentials = nodeCredentials();
    for (const credential of credentials) credential.grant.definitions!.push({ kind: "agent", id: childRef.id });
    credentials[0]!.grant.operations.push("client.getAction", "client.requestCancel"); f.auth.replace(credentials);
    const directory = mkdtempSync(join(tmpdir(), "harness-t13-execution-policy-"));
    const provider = new ExternalEffectStore(join(directory, "effects.sqlite")), effectServer = await startEffectServer(provider);
    t.after(async () => { await effectServer.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
    let release!: () => void, held = false, blockClaims = false, childCalls = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const checks: { request: PreparedActionRequest; context: PolicyContext }[] = [], failures: string[] = [];
    // Keep the original Driver attempt isolated while a controlled authorization
    // await loses eligibility; no replacement attempt can mask the assertion.
    const proxy = createServer((incoming, outgoing) => { void (async () => {
      const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks), request = JSON.parse(body.toString());
      if (blockClaims && request.method === "claim") {
        outgoing.writeHead(200, { "content-type": "application/json" });
        outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: request.requestID, binding: request.binding, ok: true, result: { assignment: null } })); return;
      }
      const response = await fetch(`${f.endpoint}${incoming.url}`, { method: "POST", headers: { "content-type": "application/json", authorization: incoming.headers.authorization!, "harness-node-capability": String(incoming.headers["harness-node-capability"] ?? "") }, body });
      const text = await response.text(), envelope = JSON.parse(text);
      if (!envelope.ok) failures.push(envelope.error.code);
      outgoing.writeHead(response.status, { "content-type": "application/json", ...(response.headers.has("harness-node-capability") ? { "harness-node-capability": response.headers.get("harness-node-capability")! } : {}) }); outgoing.end(text);
    })().catch(() => outgoing.destroy()); });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));
    const address = proxy.address(); assert(address && typeof address !== "string");
    const workerA = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const workerB = f.track(await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "worker-token" }));
    const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
    const fixedConfig = { scope: "fixed", bound: [1, "policy"] }, nodeConfig = { scope: "node", tightened: true };
    const original = { key: "child", kind: "agent" as const, target: childRef, input: { purpose: "fixed input" }, config: { flag: "fixed config" } };
    const policy: HostPolicy = { ref: policyRef, async authorize(request, context) {
      if (request.kind !== "agent" || request.target.id !== childRef.id) return true;
      checks.push({ request: structuredClone(request), context: structuredClone(context) });
      if (context.phase !== "execution") return true;
      const scope = (context.config as { scope?: string }).scope;
      if (scope === "fixed" && mode.endsWith("-await")) { held = true; blockClaims = true; await gate; }
      return !(mode === "fixed-deny" && scope === "fixed" || mode === "node-deny" && scope === "node");
    } };
    const origin = workerA.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 }, policies: [{ ref: policyRef, config: fixedConfig }] });
    const target = workerB.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 },
      ...(mode === "allowed" || mode === "node-deny" ? { policies: [{ ref: policyRef, config: nodeConfig }] } : {}) });
    origin.registerPolicy(policy); target.registerPolicy(policy);
    target.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
      const response = await fetch(`${effectServer.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: input }) });
      assert.equal(response.status, 200);
      return { payload: { kind: "succeeded", value: "executed" }, evidence: { independent: true }, measurements: [] };
    } }, { create() { return {}; } });
    target.registerAgent({ ref: childRef, validateInput(input) { assert.deepEqual(input, original.input); }, validateOutput() {}, advance(input) {
      childCalls++;
      return input.wake.kind === "start"
        ? { kind: "dispatch", continuation: { entry: "effect", state: null }, actions: [{ key: "effect", kind: "capacity", target: capacityRef, input: "child effect", config: null }], wait: { all: ["effect"] } }
        : { kind: "complete", outcome: { kind: "succeeded", value: "child result" }, remainingActions: "cancel" };
    } });
    origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
      return input.wake.kind === "start"
        ? { kind: "dispatch", continuation: { entry: "next", state: null }, actions: [original], wait: { all: ["child"] } }
        : { kind: "complete", outcome: { kind: "succeeded", value: "parent result" }, remainingActions: "cancel" };
    } });
    try {
      await target.start(); await origin.start();
      const receipt = await client.client.submit({ requestKey: `t13-policy-${mode}`, agent: agentRef, input: null, config: null });
      const action = await eventually(() => {
        const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=? AND action_key='child'", [receipt.runID])[0];
        const value = row && JSON.parse(row.snapshot_json as string); return value?.remoteRunID ? value : false;
      }, "child Action and Run durably accepted");
      if (mode.endsWith("-await")) {
        await eventually(() => held, "fixed child execution authorization awaits");
        assert.equal(childCalls, 0); assert.equal(provider.records().requests.length, 0);
        if (mode === "cancel-await") await client.client.requestCancel({ requestKey: "cancel-child-during-policy", runID: action.remoteRunID, reason: "cancel during authorization" });
        if (mode === "expiry-await") {
          const lease = f.observer.query("SELECT expires_at FROM business_leases WHERE kind='run' AND subject_id=?", [action.remoteRunID])[0]!;
          f.clock.advance((lease.expires_at as number) - f.clock.now());
        }
        if (mode === "revoke-await") {
          const revoked = structuredClone(credentials);
          revoked[0]!.grant.definitions = revoked[0]!.grant.definitions!.filter(definition => definition.kind !== "agent" || definition.id !== childRef.id);
          f.auth.replace(revoked);
        }
        release();
        await eventually(() => failures.includes("EXECUTION_FENCED") || failures.includes("FORBIDDEN"), "post-authorization eligibility is denied");
      } else if (mode === "allowed") {
        await eventually(() => {
          const row = f.observer.query("SELECT outcome_json FROM actions WHERE id=?", [action.id])[0]; return !!row?.outcome_json && JSON.parse(row.outcome_json as string).kind === "succeeded";
        }, "authorized child and its effect complete");
        assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
        assert.equal(childCalls, 2);
      } else {
        await eventually(() => {
          const row = f.observer.query("SELECT snapshot_json FROM runs WHERE id=?", [action.remoteRunID])[0]; return row && JSON.parse(row.snapshot_json as string).blocked || false;
        }, "child execution policy block");
        const child = await client.client.getRun({ runID: action.remoteRunID });
        assert.equal(child.blocked?.code, "FORBIDDEN"); assert.equal(child.outcome, null);
        assert.equal((await client.client.getAction({ actionID: action.id })).outcome, null);
      }
      if (mode !== "allowed") { assert.equal(childCalls, 0); assert.equal(provider.records().requests.length, 0); assert.equal(provider.records().effects.length, 0); }
      const execution = checks.filter(check => check.context.phase === "execution");
      assert(execution.length > 0, "fixed Agent Action policies are checked for execution");
      for (const check of execution) {
        assert.deepEqual(check.request, { ...original, policies: [{ ref: policyRef, config: fixedConfig }] });
        assert.equal(check.context.principalID, "alice"); assert.equal(check.context.rootID, receipt.runID);
        assert.equal(check.context.runID, receipt.runID, "all policy phases retain the Action-owning Run identity");
      }
      assert.deepEqual(execution.find(check => (check.context.config as { scope?: string }).scope === "fixed")?.context.config, fixedConfig);
      if (mode === "allowed" || mode === "node-deny") assert.deepEqual(execution.find(check => (check.context.config as { scope?: string }).scope === "node")?.context.config, nodeConfig, "current target-node policy also tightens the fixed request");
    } finally { blockClaims = false; release(); }
  });
}
