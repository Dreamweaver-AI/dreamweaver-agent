import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { connectHarness, type CapacityDefinition } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import type { CapacityResult, Reconciliation, Report } from "../src/contract/index.js";
import { ExternalEffectStore, FileResources, startEffectServer, type ResourceRecord } from "./fixtures/external-effects.js";
import { archiveEffectEvidence } from "./fixtures/t16-effect-evidence.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

type Boundary = { phase: string; pid: number; runID: string; actionID: string; attemptID: string; record?: ResourceRecord; receipt?: { id: string; key: string } };
function ready(child: ChildProcess): Promise<Boundary> {
  return new Promise((resolve, reject) => {
    const finish = () => { child.off("message", onMessage); child.off("exit", onExit); child.off("error", onError); };
    const onMessage = (value: unknown) => { finish(); resolve(value as Boundary); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => { finish(); reject(new Error(`fixture exited before effect boundary: ${code}/${signal}`)); };
    const onError = (error: Error) => { finish(); reject(error); };
    child.once("message", onMessage); child.once("exit", onExit); child.once("error", onError);
  });
}

for (const mode of ["files", "opaque", "idempotent", "absent-query"] as const) test(`T16 real coordinator process termination with independent ${mode} evidence`, { timeout: 20_000 }, async t => {
  const providerMode = mode === "idempotent" || mode === "absent-query";
  const directory = mkdtempSync(join(tmpdir(), `harness-t16-${mode}-`));
  const databasePath = join(directory, "coordinator.sqlite"), resourcePath = join(directory, "resources");
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite")), server = await startEffectServer(provider);
  const child = fork(fileURLToPath(new URL("./fixtures/t16-effect-worker.ts", import.meta.url)), [databasePath, mode, resourcePath, server.url],
    { windowsHide: true, execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"] });
  let observer: SQLiteStore | undefined, restarted: Awaited<ReturnType<typeof startCoordinator>> | undefined;
  let evidenceDirectory: string | undefined;
  let worker: Awaited<ReturnType<typeof connectHarness>> | undefined, client: Awaited<ReturnType<typeof connectHarness>> | undefined;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const exiting = once(child, "exit"); child.kill("SIGKILL"); await exiting; }
    await worker?.close(); await client?.close(); await restarted?.close(); observer?.close();
    await server.close(); provider.close();
    // Archive independent effects and an allowlisted coordinator projection;
    // the original coordinator DB contains a secret and is never copied.
    if (evidenceDirectory) archiveEffectEvidence(directory, evidenceDirectory);
    rmSync(directory, { recursive: true, force: true });
  });
  const boundary = await ready(child);
  if (process.env.HARNESS_T16_EVIDENCE_DIR) evidenceDirectory = resolve(process.env.HARNESS_T16_EVIDENCE_DIR, `${mode}-${boundary.runID}`);
  assert.notEqual(boundary.pid, process.pid);
  observer = new SQLiteStore(databasePath, { readOnly: true });
  const originalRun = JSON.parse(observer.query("SELECT snapshot_json FROM runs WHERE id=?", [boundary.runID])[0]!.snapshot_json as string);
  const originalAction = JSON.parse(observer.query("SELECT snapshot_json FROM actions WHERE id=?", [boundary.actionID])[0]!.snapshot_json as string);
  const frames = observer.query("SELECT id,number,input_json FROM frames WHERE run_id=? ORDER BY number", [boundary.runID]);
  assert.equal(originalRun.lifecycle, "suspended"); assert.equal(originalAction.latestAttempt.id, boundary.attemptID);
  assert.equal(originalAction.latestAttempt.executeDispatched, true); assert.equal(originalAction.outcome, null);
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [boundary.actionID])[0]!.n, 0);
  if (!providerMode) assert.equal(originalAction.checkpoint.value.writeID, boundary.record!.writeID);
  const exit = once(child, "exit"); child.kill("SIGKILL"); await exit;
  const oldWriterStopped = child.exitCode !== null || child.signalCode !== null; assert.equal(oldWriterStopped, true);
  const resources = new FileResources(resourcePath);
  if (!providerMode) {
    assert.deepEqual(resources.read("file/one"), boundary.record);
    assert.equal(resources.read("file/two"), null); assert.equal(resources.read("file/three"), null);
  } else {
    assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1);
    assert.equal(provider.records().effects[0]!.id, boundary.receipt!.id);
  }
  restarted = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()), node: { sessionTTLms: 10_000, assignmentTTLms: 600, heartbeatMs: 100, pollMs: 5 } });
  worker = await connectHarness({ endpoint: restarted.endpoint, tokenProvider: () => "worker-token" });
  client = await connectHarness({ endpoint: restarted.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-b", concurrency: { runs: 1, actions: 1 } });
  const calls: { phase: string; attemptID: string; actionID: string }[] = [];
  const capacity: CapacityDefinition = { ref: capacityRef, validateInput() {}, validateOutput() {}, async reconcile(_input, context): Promise<Report<Reconciliation>> {
    calls.push({ phase: "reconcile", attemptID: context.attemptID, actionID: context.actionID });
    assert.equal(context.actionID, boundary.actionID);
    if (mode === "absent-query") {
      // The provider really applied the effect, but this lookup cannot find it.
      const lookup = await fetch(`${server.url}/effects/${context.actionID}`);
      assert.equal(lookup.status, 404); await lookup.arrayBuffer();
      return { payload: { kind: "unresolved", reason: { code: "PROVIDER_NOT_FOUND", message: "lookup absence cannot prove no effect", details: null } }, evidence: { status: 404 }, measurements: [] };
    }
    if (mode === "opaque") return { payload: { kind: "unresolved", reason: { code: "OPAQUE_TOOL", message: "tool cannot prove completed operations", details: null } }, evidence: null, measurements: [] };
    if (mode === "files") {
      assert.equal(oldWriterStopped, true);
      assert.deepEqual(resources.read("file/one"), boundary.record);
      assert.equal(resources.read("file/two"), null); assert.equal(resources.read("file/three"), null);
      assert.deepEqual(context.checkpoint.value, { completed: ["file/one"], writeID: boundary.record!.writeID });
      return { payload: { kind: "retryable" }, evidence: { firstWriteID: boundary.record!.writeID, oldWriterPID: boundary.pid, writerStopped: true }, measurements: [] };
    }
    const effect = provider.records().effects[0]!;
    assert.equal(effect.id, boundary.receipt!.id); assert.equal(effect.key, boundary.actionID);
    return { payload: { kind: "retryable" }, evidence: { dedupeKey: effect.key, receipt: effect.id }, measurements: [] };
  }, async execute(_input, context): Promise<Report<CapacityResult>> {
    calls.push({ phase: "execute", attemptID: context.attemptID, actionID: context.actionID });
    if (mode === "absent-query") {
      await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: `${context.actionID}:unsafe-repeat`, value: "duplicate" }) }).then(response => response.arrayBuffer());
      return { payload: { kind: "succeeded", value: "unsafe repeat" }, evidence: { unexpected: true }, measurements: [] };
    }
    if (mode === "opaque") throw new Error("opaque tool must not be re-executed");
    if (mode === "files") {
      assert.deepEqual(resources.read("file/one"), boundary.record);
      resources.write("file/two", "content-two"); resources.write("file/three", "content-three");
      return { payload: { kind: "succeeded", value: "three files" }, evidence: { firstWriteID: boundary.record!.writeID }, measurements: [] };
    }
    const response = await fetch(`${server.url}/effects`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: context.actionID, value: "once" }) });
    const receipt = await response.json() as { id: string; key: string };
    assert.equal(receipt.id, boundary.receipt!.id);
    return { payload: { kind: "succeeded", value: "provider recovered" }, evidence: { receipt }, measurements: [] };
  } };
  node.registerCapacity(capacity, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    assert.notEqual(input.wake.kind, "start");
    return { kind: "complete", outcome: { kind: "succeeded", value: "done" }, remainingActions: "cancel" };
  } });
  await node.start();
  if (mode === "opaque" || mode === "absent-query") {
    const code = mode === "opaque" ? "OPAQUE_TOOL" : "PROVIDER_NOT_FOUND";
    const blocked = await eventually(() => { const row = observer!.query("SELECT snapshot_json FROM actions WHERE id=?", [boundary.actionID])[0]; const action = row && JSON.parse(row.snapshot_json as string); return (action?.blocked?.code === code || !!action?.outcome) && action; }, "unresolved effect is classified");
    assert.equal(blocked.blocked?.code, code);
    assert.equal(blocked.outcome, null); assert.equal(blocked.executionCount, 1);
    assert.deepEqual(calls.map(call => call.phase), ["reconcile"]);
    assert.equal(resources.read("file/two"), null); assert.equal(resources.read("file/three"), null);
    if (providerMode) { assert.equal(provider.records().requests.length, 1); assert.equal(provider.records().effects.length, 1); }
  } else {
    const finished = await eventually(() => { const row = observer!.query("SELECT snapshot_json FROM runs WHERE id=?", [boundary.runID])[0]; const run = row && JSON.parse(row.snapshot_json as string); return run?.outcome?.kind === "succeeded" && run; }, "Run completes after effect recovery");
    assert.equal(finished.id, boundary.runID); assert.deepEqual(calls.map(call => call.phase), ["reconcile", "execute"]);
    assert.equal(calls[0]!.attemptID, calls[1]!.attemptID); assert.notEqual(calls[0]!.attemptID, boundary.attemptID);
    if (mode === "files") {
      const writes = resources.writes(); assert.equal(writes.length, 3);
      assert.equal(resources.read("file/one")!.writeID, boundary.record!.writeID);
      assert.equal(resources.read("file/two")!.content, "content-two"); assert.equal(resources.read("file/three")!.content, "content-three");
    } else {
      const records = provider.records(); assert.equal(records.requests.length, 2); assert.equal(records.effects.length, 1);
      assert.equal(records.requests[0]!.key, boundary.actionID); assert.equal(records.requests[1]!.key, boundary.actionID);
      assert.equal(records.effects[0]!.id, boundary.receipt!.id);
    }
  }
  const afterAction = JSON.parse(observer.query("SELECT snapshot_json FROM actions WHERE id=?", [boundary.actionID])[0]!.snapshot_json as string);
  assert.equal(afterAction.id, originalAction.id); assert.equal(afterAction.runID, originalAction.runID);
  assert.deepEqual(observer.query("SELECT id,number,input_json FROM frames WHERE run_id=? AND number=1", [boundary.runID]), frames);
  t.diagnostic(JSON.stringify({ mode, oldPID: boundary.pid, recoveryPID: process.pid, runID: boundary.runID, actionID: boundary.actionID, oldAttemptID: boundary.attemptID,
    recoveryCalls: calls, oldWriterStopped, initialFrame: frames[0], outcome: afterAction.outcome, blocked: afterAction.blocked, evidenceDirectory: evidenceDirectory ?? null,
    resources: providerMode ? undefined : resources.writes(), provider: providerMode ? provider.records() : undefined }));
});
