import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { ExternalEffectStore, startEffectServer } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

test("T15 recheck-only survives actual worker process termination without execute", { timeout: 20000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 120_000, assignmentTTLms: 2_000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "admin-token", grant: { principalID: "admin", roles: ["admin"], operations: ["admin.recheckAction", "client.getAction"], managedPrincipalIDs: ["alice"], definitions: [{ kind: "capacity", id: capacityRef.id }, { kind: "agent", id: agentRef.id }] } });
  f.auth.replace(credentials);
  const directory = mkdtempSync(join(tmpdir(), "harness-t15-kill-provider-"));
  const provider = new ExternalEffectStore(join(directory, "effects.sqlite")), server = await startEffectServer(provider);
  t.after(async () => { await server.close(); provider.close(); rmSync(directory, { recursive: true, force: true }); });
  let recoveryReconciles = 0, forbiddenExecutes = 0;
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const admin = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "admin-token" }));
  const origin = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  origin.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: "effect" }) });
    throw new Error("provider response lost");
  }, async reconcile() { throw new Error("origin must stop before recheck"); } }, { create() { return {}; } });
  origin.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() { return { kind: "dispatch", continuation: { entry: "wait", state: null }, actions: [{ key: "one", kind: "capacity", target: capacityRef, input: null, config: null }], wait: { all: ["one"] } }; } });
  let child: ReturnType<typeof fork> | undefined;
  try {
    await origin.start(); const run = await client.client.submit({ requestKey: "recheck-process-run", agent: agentRef, input: null, config: null });
    const action = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE run_id=?", [run.runID])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.blocked ? view : false; }, "blocked original effect");
    const fixedRequest = action.request; assert.equal(provider.records().requests.length, 1);
    await origin.stop({ mode: "interrupt", timeoutMs: 500 });
    child = fork(fileURLToPath(new URL("./fixtures/t15-recheck-worker.ts", import.meta.url)), [f.endpoint], { windowsHide: true, execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
    t.after(() => { if (child && child.exitCode === null && child.signalCode === null) child.kill(); });
    const [ready] = await once(child, "message") as [{ kind: string; pid: number }]; assert.equal(ready.kind, "ready");
    const before = await admin.client.getAction({ actionID: action.id });
    const request = { requestKey: "recheck-process", actionID: action.id, expectedRevision: before.revision, reason: "inspect effect" };
    const entered = once(child, "message"); const originalReceipt = await admin.admin.recheckAction(request);
    const [old] = await entered as [{ kind: string; pid: number; runID: string; actionID: string; attemptID: string }];
    assert.equal(old.kind, "reconcile-entered"); assert.equal(old.actionID, action.id); assert.equal(old.runID, run.runID); assert.notEqual(old.pid, process.pid);
    const oldAttempt = f.observer.query("SELECT * FROM action_attempt_state WHERE attempt_id=?", [old.attemptID])[0]!;
    assert.equal(oldAttempt.mode, "recheck-only"); assert.equal(oldAttempt.execute_dispatched, 0);
    const exit = once(child, "exit"); child.kill(); await exit;
    f.clock.advance(2_001);
    const replacementSession = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
    const replacement = replacementSession.createNode({ nodeID: "consumer-node", concurrency: { runs: 1, actions: 1 } });
    replacement.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute() { forbiddenExecutes++; throw new Error("execute forbidden"); }, async reconcile(_input, context) {
      recoveryReconciles++; assert.equal(context.actionID, action.id);
      return { payload: { kind: "unresolved", reason: { code: "STILL_UNKNOWN", message: "further evidence required", details: null } }, evidence: null, measurements: [] };
    } }, { create() { return {}; } });
    await replacement.start();
    const recovered = await eventually(() => { const row = f.observer.query("SELECT snapshot_json FROM actions WHERE id=?", [action.id])[0]; const view = row && JSON.parse(row.snapshot_json as string); return view?.latestAttempt?.id !== old.attemptID && view?.latestAttempt?.finishedAt !== null && view?.blocked?.code === "STILL_UNKNOWN" ? view : false; }, "recheck-only recovered after worker process exit");
    assert.equal(recoveryReconciles, 1); assert.equal(forbiddenExecutes, 0); assert.equal(recovered.latestAttempt.mode, "recheck-only");
    assert.equal(recovered.latestAttempt.executeDispatched, false); assert.equal(recovered.recheckRequested, false); assert.deepEqual(recovered.request, fixedRequest);
    assert.equal(recovered.executionCount, 1); assert.equal(recovered.outcome, null); assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    assert.deepEqual(await admin.admin.recheckAction(request), originalReceipt);
    t.diagnostic(`recheck process termination: ${JSON.stringify({ oldPID: old.pid, recoveryPID: process.pid, runID: run.runID, actionID: action.id, oldAttemptID: old.attemptID, recoveredAttemptID: recovered.latestAttempt.id, requestKey: request.requestKey, providerReceipt: provider.records().effects[0]!.id, providerRequests: provider.records().requests.length })}`);
  } finally { if (child && child.exitCode === null && child.signalCode === null) child.kill(); }
});
