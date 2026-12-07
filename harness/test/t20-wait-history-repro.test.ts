import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type HistoryRecord } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { hasWaitResolutionEvents, waitResolutionEvents } from "../src/execution/wait-history.js";
import type { Fact } from "../src/contract/index.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";
import { seedConnection } from "./fixtures/connection.js";
import { batch } from "./fixtures/storage.js";

test("T20 oversized wait history preserves every fact in ordered SDK pages", { timeout: 15_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-wait-history-")), databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getAction", "client.getHistory");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 } });
  let calls = 0;
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    calls++; provider.apply(context.actionID, "performed");
    return { payload: { kind: "failed", error: { code: "EXPECTED", message: "m".repeat(150), details: null } }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" };
    const actions = Array.from({ length: 8 }, (_, index) => ({ key: `item-${index}`, kind: "capacity" as const, target: capacityRef, input: null, config: null }));
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions, wait: { all: actions.map(action => action.key) } };
  } });
  try {
    assert.equal((await client.getInfo()).maxResponseBytes, 2500);
    await node.start();
    const receipt = await client.client.submit({ requestKey: "wait-history-repro", agent: agentRef, input: null, config: null });
    const event = await eventually(() => observer.query("SELECT id,sequence,data_json FROM history WHERE subject_id=? AND type='wait.resolved'", [receipt.runID])[0], "wait resolution")
      .catch(error => { throw new Error(`${error.message}; calls=${calls}; work=${JSON.stringify(observer.query("SELECT kind,stage FROM work_items"))}`); });
    const data = JSON.parse(event.data_json as string);
    assert.equal(data.factCount, 8); assert.equal(data.representation, "events");
    const actions = observer.query("SELECT id FROM actions WHERE run_id=?", [receipt.runID]);
    assert.equal(actions.length, 8); assert.equal(calls, 8); assert.equal(provider.records().effects.length, 8);
    for (const action of actions) assert.equal((await client.client.getAction({ actionID: action.id as string })).outcome?.kind, "failed");
    const facts = observer.query("SELECT id,action_id,outcome_json FROM facts WHERE run_id=? ORDER BY id", [receipt.runID]);
    assert.equal(facts.length, 8);
    const history: HistoryRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 1, ...(cursor ? { cursor } : {}) });
      history.push(...page.items); cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert(history.every((item, index) => index === 0 || item.sequence > history[index - 1]!.sequence));
    const chunks = history.filter(item => item.type === "wait.fact" && (item.data as { waitID: string }).waitID === data.waitID);
    assert.equal(chunks.length, 8);
    const reconstructed = chunks.map((item, index) => {
      const chunk = item.data as { waitID: string; index: number; factCount: number; fact: { id: string; actionID: string; outcome: unknown } };
      assert.equal(chunk.index, index); assert.equal(chunk.factCount, 8); return chunk.fact;
    });
    const wake = JSON.parse(observer.query("SELECT wake_json FROM waits WHERE id=?", [data.waitID])[0]!.wake_json as string);
    assert.deepEqual(reconstructed, wake.facts);
    assert(hasWaitResolutionEvents(observer, receipt.runID, data.waitID, wake.facts as Fact[]));
    assert.equal(hasWaitResolutionEvents(observer, receipt.runID, data.waitID, [...wake.facts].reverse() as Fact[]), false);
    for (const fact of reconstructed) {
      const stored = facts.find(item => item.id === fact.id)!;
      assert.equal(stored.action_id, fact.actionID); assert.deepEqual(JSON.parse(stored.outcome_json as string), fact.outcome);
    }
    await worker.close(); await client.close(); await service.close();
    const restarted = await startCoordinator({ databasePath, authentication: new StaticAuthentication(credentials), limits: { maxResponseBytes: 2500, maxValueBytes: 5000 } });
    const reconnected = await connectHarness({ endpoint: restarted.endpoint, tokenProvider: () => "alice-token" });
    try {
      const after: HistoryRecord[] = []; let next: string | undefined;
      do {
        const page = await reconnected.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 1, ...(next ? { cursor: next } : {}) });
        after.push(...page.items); next = page.nextCursor ?? undefined;
      } while (next);
      const persisted = after.filter(item => item.type === "wait.fact" && (item.data as { waitID: string }).waitID === data.waitID)
        .map(item => (item.data as { fact: unknown }).fact);
      assert.deepEqual(persisted, reconstructed);
      assert(hasWaitResolutionEvents(observer, receipt.runID, data.waitID, wake.facts as Fact[]));
    } finally { await reconnected.close(); await restarted.close(); }
    console.log("T20_WAIT_HISTORY_GUARD", JSON.stringify({ runID: receipt.runID, waitID: data.waitID, eventID: event.id, sequence: event.sequence,
      eventDataBytes: Buffer.byteLength(event.data_json as string), maxResponseBytes: 2500, facts: facts.map(({ id, action_id }) => ({ id, action_id })), effects: provider.records().effects.map(effect => ({ id: effect.id, key: effect.key })), calls }));
  } finally { await worker.close(); await client.close(); observer.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("T20 timeout history proof reconstructs ordered facts and pending keys after reopening", () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-wait-timeout-proof-")), path = join(directory, "db.sqlite");
  seedConnection(path);
  const store = new SQLiteStore(path);
  const facts: Fact[] = [{ id: "fact", actionID: "alice-action", actionKey: "echo", outcome: { kind: "succeeded", value: "retained" } }];
  const pending = ["a", "b", "c", "d"].map(prefix => prefix.repeat(300));
  try {
    const events = waitResolutionEvents(store, "alice-root", "wait-timeout", facts, 1024, pending);
    assert.deepEqual(events.map(item => item.type), ["wait.resolved", "wait.fact", "wait.pending", "wait.pending", "wait.pending", "wait.pending"]);
    store.commit({ ...batch("wait-timeout-proof", []), events });
    assert(hasWaitResolutionEvents(store, "alice-root", "wait-timeout", facts, pending));
    assert.equal(hasWaitResolutionEvents(store, "alice-root", "wait-timeout", facts, pending.slice(1)), false);
  } finally { store.close(); }
  const reopened = new SQLiteStore(path, { readOnly: true });
  try {
    assert(hasWaitResolutionEvents(reopened, "alice-root", "wait-timeout", facts, pending));
    assert.equal(hasWaitResolutionEvents(reopened, "alice-root", "wait-timeout", facts, [...pending].reverse()), false);
  } finally { reopened.close(); rmSync(directory, { recursive: true, force: true }); }
});
