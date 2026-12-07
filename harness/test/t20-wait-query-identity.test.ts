import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, type HistoryRecord } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, capacityRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 wait history remains complete for a long administrator identity and request ID, including after restart", { timeout: 20000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-wait-query-")), databasePath = join(directory, "coordinator.sqlite");
  const credentials = nodeCredentials(); credentials[0]!.grant.operations.push("client.getHistory");
  credentials.push({ token: "admin-token", grant: { principalID: `admin-${"a".repeat(2800)}`, roles: ["admin"],
    operations: ["client.getHistory"], definitions: [{ kind: "agent", id: agentRef.id }, { kind: "capacity", id: capacityRef.id }], managedPrincipalIDs: ["alice"] } });
  const authentication = new StaticAuthentication(credentials);
  let service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 8000, maxValueBytes: 5000 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const provider = new ExternalEffectStore(join(directory, "provider.sqlite"));
  let worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  let owner = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  let admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
  t.after(async () => { await worker.close(); await owner.close(); await admin.close(); observer.close(); provider.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 2 } });
  node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(_input, context) {
    provider.apply(context.actionID, "performed");
    return { payload: { kind: "failed", error: { code: "EXPECTED", message: "m".repeat(600), details: null } }, evidence: null, measurements: [] };
  } }, { create() { return {}; } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(input) {
    if (input.wake.kind !== "start") return { kind: "complete", outcome: { kind: "succeeded", value: null }, remainingActions: "cancel" };
    const actions = Array.from({ length: 8 }, (_, index) => ({ key: `item-${index}`, kind: "capacity" as const, target: capacityRef, input: null, config: null }));
    return { kind: "dispatch", continuation: { entry: "next", state: null }, actions, wait: { all: actions.map(action => action.key) } };
  } });
  await node.start();
  const receipt = await owner.client.submit({ requestKey: "wait-identity", agent: agentRef, input: null, config: null });
  const row = await eventually(() => observer.query("SELECT data_json FROM history WHERE subject_id=? AND type='wait.resolved'", [receipt.runID])[0], "wait resolution");
  const wake = JSON.parse(observer.query("SELECT wake_json FROM waits WHERE run_id=?", [receipt.runID])[0]!.wake_json as string);
  const facts = observer.query("SELECT id,action_id,outcome_json FROM facts WHERE run_id=?", [receipt.runID]);
  assert.equal(facts.length, 8); assert.equal(provider.records().effects.length, 8); assert.equal(provider.records().requests.length, 8);
  t.diagnostic(JSON.stringify({ runID: receipt.runID, waitID: wake.waitID, eventBytes: Buffer.byteLength(row.data_json as string),
    maxResponseBytes: (await owner.getInfo()).maxResponseBytes, adminPrincipalBytes: Buffer.byteLength(credentials[2]!.grant.principalID), facts: facts.map(item => item.id) }));
  async function sdkHistory(): Promise<HistoryRecord[]> {
    const history: HistoryRecord[] = []; let cursor: string | undefined;
    do { const page = await admin.client.getHistory({ subject: { kind: "run", runID: receipt.runID }, limit: 1, ...(cursor ? { cursor } : {}) }); history.push(...page.items); cursor = page.nextCursor ?? undefined; } while (cursor);
    return history;
  }
  async function rawHistory(fragmented: boolean): Promise<HistoryRecord[] | null> {
    const history: HistoryRecord[] = []; let cursor: string | undefined;
    do {
      const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token",
        ...(fragmented ? { "harness-fragment-version": "2", "harness-fragment-limit": "8000" } : {}) },
        body: JSON.stringify({ protocolVersion: "harness/1", requestID: `${randomUUID()}${"r".repeat(3200)}`, binding: owner.binding, method: "client.getHistory",
          params: { subject: { kind: "run", runID: receipt.runID }, limit: 1, ...(cursor ? { cursor } : {}) } }) });
      let current = response, raw: string;
      if (current.headers.get("harness-fragment-version") === "2") {
        const id = current.headers.get("harness-fragment-id")!, digest = current.headers.get("harness-fragment-sha256")!, total = Number(current.headers.get("harness-fragment-total"));
        const bytes: Buffer[] = []; let offset = 0;
        for (;;) {
          assert.equal(current.headers.get("harness-fragment-id"), id); assert.equal(Number(current.headers.get("harness-fragment-offset")), offset);
          const part = Buffer.from(await current.arrayBuffer()); bytes.push(part); offset += part.length;
          if (offset === total) break;
          current = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" }, body: JSON.stringify({ id, offset }) });
        }
        const complete = Buffer.concat(bytes);
        assert.equal(createHash("sha256").update(complete).digest("hex"), digest);
        raw = complete.toString("utf8");
        await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" }, body: JSON.stringify({ id, release: true }) });
      } else raw = await current.text();
      const envelope = JSON.parse(raw) as { ok: boolean; result: { items: HistoryRecord[]; nextCursor: string | null }; error: unknown };
      if (!envelope.ok && !fragmented) {
        assert.equal((envelope.error as { code?: string }).code, "LIMIT_EXCEEDED");
        return null;
      }
      assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
      history.push(...envelope.result.items); cursor = envelope.result.nextCursor ?? undefined;
    } while (cursor);
    return history;
  }
  function verify(history: HistoryRecord[]) {
    const resolution = history.find(item => item.type === "wait.resolved" && (item.data as { waitID: string }).waitID === wake.waitID)!;
    assert(resolution);
    const data = resolution.data as { facts?: typeof wake.facts; representation?: string };
    const found = data.facts ?? history.filter(item => item.type === "wait.fact" && (item.data as { waitID: string }).waitID === wake.waitID).map(item => (item.data as { fact: unknown }).fact);
    assert.deepEqual(found, wake.facts);
  }
  const [sdk, raw, legacy] = await Promise.allSettled([sdkHistory(), rawHistory(true), rawHistory(false)]);
  t.diagnostic(JSON.stringify({ adminQuery: sdk.status === "fulfilled" ? "success" : String(sdk.reason),
    longRequestIDQuery: raw.status === "fulfilled" ? "success" : String(raw.reason) }));
  assert.equal(sdk.status, "fulfilled");
  assert.equal(raw.status, "fulfilled");
  assert.equal(legacy.status, "fulfilled");
  if (legacy.status === "fulfilled") assert.equal(legacy.value, null, "unnegotiated legacy requests reject the oversized history item");
  if (sdk.status === "fulfilled" && raw.status === "fulfilled") { assert(raw.value); verify(sdk.value); verify(raw.value); }
  await worker.close(); await owner.close(); await admin.close(); await service.close();
  service = await startCoordinator({ databasePath, authentication, limits: { maxResponseBytes: 8000, maxValueBytes: 5000 } });
  worker = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "worker-token" });
  owner = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  admin = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "admin-token" });
  verify(await sdkHistory()); const after = await rawHistory(true); assert(after); verify(after);
  assert.equal(provider.records().effects.length, 8); assert.equal(provider.records().requests.length, 8);
});
