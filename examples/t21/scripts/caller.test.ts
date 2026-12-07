import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import type { ActionView, HarnessSession } from "@dreamweaver_ai/agent/harness";
import { loadSaved, rememberCommand, request, saveRunID, waitForRun } from "../state.js";
import { adopt, settleFromReceipt } from "../admin.js";

function journal(t: TestContext) {
  const root = fileURLToPath(new URL("../../../.artifacts/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const previous = { endpoint: process.env.HARNESS_ENDPOINT, journal: process.env.T21_JOURNAL };
  process.env.HARNESS_ENDPOINT = "http://example.invalid";
  process.env.T21_JOURNAL = mkdtempSync(`${root}t21-caller-`);
  t.after(() => {
    for (const [key, value] of [["HARNESS_ENDPOINT", previous.endpoint], ["T21_JOURNAL", previous.journal]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  });
  return { binding: { domainID: "domain", principalID: "caller" } } as HarnessSession;
}

test("journal preserves original identity and refuses changed requests", t => {
  const session = journal(t);
  const original = request(session, "text", "hello", { a: 1, b: 2 });
  assert.deepEqual(request(session, "text", "hello", { b: 2, a: 1 }), original);
  assert.throws(() => request(session, "text", "changed", { a: 1, b: 2 }), /different request/);
  assert.throws(() => request(session, "text", "hello", { a: 3 }), /different request/);
  assert.deepEqual(loadSaved(session, "text"), original);
  saveRunID(session, "text", original.requestKey, "run-1");
  assert.throws(() => saveRunID(session, "text", "another-key", "run-1"), /different request/);
  assert.throws(() => loadSaved(session, "../text"), /Invalid journal name/);
});

test("completed Run is authoritative even when Action details are unavailable", async () => {
  let detailReads = 0;
  const session = { client: {
    async getRun() { return { id: "run", lifecycle: "completed", outcome: { kind: "succeeded", value: "done" } }; },
    async listActions() { detailReads++; throw new Error("Details offline"); },
  } } as unknown as HarnessSession;
  const result = await waitForRun(session, "request", "run");
  assert.equal(result.state, "completed"); assert.equal(detailReads, 0);
  assert.deepEqual(result.run?.outcome, { kind: "succeeded", value: "done" });
});

test("management replay preserves revision and evidence without new provider or pointer reads", async t => {
  const session = journal(t), checked: string[] = [];
  const receipt = { id: "receipt", actionID: "action", version: "1", input: "hello", output: "HELLO" };
  const settle = rememberCommand(session, "settle", { actionID: "action", expectedRevision: 3,
    resolution: { kind: "settle", result: { kind: "succeeded", value: "HELLO" }, measurements: [] }, evidence: { receipt } });
  const adoption = rememberCommand(session, "adopt", { kind: "capacity", ref: { id: "t21.process-text", version: "2" }, expectedRevision: 1, evidence: { reason: "verified" } });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Audit service offline"); });
  Object.assign(session, {
    client: {
      async getCommand({ requestKey }: { requestKey: string }) { checked.push(requestKey); return { operation: requestKey === settle.requestKey ? "resolveAction" : "adoptVersion", status: "applied" }; },
      async getVersion() { throw new Error("Pointer lookup should not precede replay"); },
    },
    admin: {
      async resolveAction(value: unknown) { assert.deepEqual(value, settle); return "settled"; },
      async adoptVersion(value: unknown) { assert.deepEqual(value, adoption); return "adopted"; },
    },
  });
  const action = { id: "action", revision: 9, request: { target: { version: "1" }, input: "hello" } } as ActionView;
  assert.equal(await settleFromReceipt(session, "settle", action), "settled");
  assert.equal(await adopt(session, "adopt", "2", { reason: "verified" }), "adopted");
  assert.deepEqual(checked, [settle.requestKey, adoption.requestKey]);
  await assert.rejects(adopt(session, "adopt", "1", { reason: "verified" }), /different request/);
  await assert.rejects(settleFromReceipt(session, "settle", { ...action, id: "other" }), /different Action/);
});
