import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { NodeService } from "../src/capacity/index.js";
import type { NodeRPCRequest, SubmitRequest, ValidationAssignment } from "../src/contract/index.js";
import { createSubmitService } from "../src/execution/index.js";
import type { PrincipalGrant } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ManualClock } from "./fixtures/control.js";
import { agentRef, registration } from "./fixtures/node.js";

const batchSize = 16;
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const commandKey = (principal: string, requestKey: string) => JSON.stringify([principal, requestKey]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "harness-submit-scheduler-"));
  const clock = new ManualClock(1_000);
  const store = new SQLiteStore(join(directory, "domain.sqlite"), { clock });
  const nodes = new NodeService(store, { clock });
  const registered = registration("node-a");
  const nodeRequest = (method: NodeRPCRequest["method"], params: unknown) => ({ protocolVersion: "harness/1", requestID: "scheduler-test",
    binding: { domainID: store.domainID, principalID: "worker" }, method, params }) as NodeRPCRequest;
  await nodes.handle(nodeRequest("register", registered), "worker");
  const submissions = createSubmitService(store, { clock, prepareTimeoutMs: 30_000, retryAfterMs: 1_000, pollMs: 60_000,
    maxValueBytes: 262_144, maxFrameBytes: 1_048_576, maxResponseBytes: 4_194_304, defaultLimits: { maxDepth: 16, maxActions: 1_000, maxFrames: 1_000,
      maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, authorizePrincipal() {} });
  const pending: Promise<unknown>[] = [];
  function submit(request: SubmitRequest, principalID = "alice") {
    const grant: PrincipalGrant = { principalID, roles: ["client"], operations: ["client.submit"],
      definitions: [{ kind: "agent", id: agentRef.id }] };
    const result = submissions.submit(request, grant);
    // Closing the fixture deliberately leaves unvalidated commands pending.
    // Attach rejection handling before yielding to prevent teardown-only errors.
    pending.push(result.catch(error => error));
    return result;
  }
  t.after(async () => {
    submissions.close();
    await Promise.allSettled(pending);
    store.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert(basename(directory).startsWith("harness-submit-scheduler-"));
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, nodes, registered, nodeRequest, submissions, submit };
}

function queueRead(sql: string): boolean {
  return /\bFROM\s+commands\b/i.test(sql) && /\boperation\s*=\s*\?/i.test(sql) && /\bstatus\s*=\s*\?/i.test(sql);
}

test("T05 pending submit waiters share one scheduled scan instead of each rescanning the queue", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const query = f.store.query.bind(f.store);
  const pages: ReturnType<SQLiteStore["query"]>[] = [];
  const firstPageTurn = deferred<void>();
  t.mock.method(f.store, "query", (...args: Parameters<SQLiteStore["query"]>) => {
    const rows = query(...args);
    if (queueRead(args[0])) {
      pages.push(rows);
      if (pages.length === 1) setImmediate(() => firstPageTurn.resolve());
    }
    return rows;
  });
  const request = { requestKey: "shared-pending", agent: agentRef, input: "valid but not yet checked", config: null };
  for (let index = 0; index < 96; index++) void f.submit(request);
  assert.equal(pages.length, 0, "Admission requests must coalesce work for a later event-loop turn");
  f.submissions.start();
  await firstPageTurn.promise;
  // A waiter that incorrectly requests another scan on every wake creates an
  // extra setImmediate chain. Drain several turns without waiting for a timer.
  for (let turn = 0; turn < 4; turn++) await nextTurn();
  assert.equal(pages.length, 1, "Waking 96 callers must not schedule 96 queue scans or a rescan loop");
  assert.equal(pages[0]!.length, 1);
  assert.equal(Object.hasOwn(pages[0]![0]!, "request_json"), false, "Queue scans must not materialize full request payloads");
  assert.equal(query("SELECT count(*) n FROM commands WHERE status=?", ["pending"])[0]!.n, 1);
  assert.equal(query("SELECT count(*) n FROM runs")[0]!.n, 0);
});

test("T05 bounded keyset batches yield between pages and reach a ready tail behind pending commands", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const query = f.store.query.bind(f.store);
  const pages: ReturnType<SQLiteStore["query"]>[] = [];
  const visited = new Set<string>();
  const total = 51;
  const allVisited = deferred<void>();
  const firstPageTurn = deferred<{ visited: number; pages: number }>();
  t.mock.method(f.store, "query", (...args: Parameters<SQLiteStore["query"]>) => {
    const [sql, params = []] = args;
    const rows = query(...args);
    if (queueRead(sql)) {
      pages.push(rows);
      if (pages.length === 1) setImmediate(() => firstPageTurn.resolve({ visited: visited.size, pages: pages.length }));
    }
    if (/\bFROM\s+submit_preparations\s+p\s+JOIN\s+prepare_rounds\b/i.test(sql)) {
      visited.add(commandKey(params[0] as string, params[1] as string));
      if (visited.size === total) allVisited.resolve();
    }
    return rows;
  });

  const keys: string[] = [];
  let tail!: Promise<unknown>;
  // All timestamps tie. Repeated request keys across principals force the
  // cursor to carry principal_id as well as created_at and request_key.
  for (const principal of ["charlie", "alice", "bravo"]) {
    for (let index = 16; index >= 0; index--) {
      const requestKey = `same-${String(index).padStart(2, "0")}`;
      const result = f.submit({ requestKey, agent: agentRef, input: { principal, requestKey }, config: null }, principal);
      keys.push(commandKey(principal, requestKey));
      if (principal === "charlie" && index === 16) tail = result;
    }
  }
  assert.equal(pages.length, 0);
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline && query("SELECT count(*) n FROM submit_preparations")[0]!.n !== total) await nextTurn();
  const tailRound = query("SELECT round_id FROM submit_preparations WHERE principal_id=? AND request_key=?", ["charlie", "same-16"])[0]!.round_id;
  let acceptedTail = false;
  for (let claim = 0; claim < total; claim++) {
    const result = await f.nodes.handle(f.nodeRequest("claim", { nodeID: f.registered.nodeID,
      incarnation: f.registered.incarnation, claimRequestID: `scheduler-claim-${claim}` }), "worker") as { assignment: ValidationAssignment | null };
    assert(result.assignment, "Every pending validation job remains claimable before the scheduler starts");
    if (result.assignment.roundID === tailRound) {
      await f.nodes.handle(f.nodeRequest("report", { nodeID: f.registered.nodeID, incarnation: f.registered.incarnation,
        assignment: result.assignment, conclusion: { valid: true, issue: null } }), "worker");
      acceptedTail = true;
      break;
    }
  }
  assert(acceptedTail, "Use a real claimed and accepted validator report for the tail");
  f.submissions.start();
  const yielded = await firstPageTurn.promise;
  assert.deepEqual(yielded, { visited: batchSize, pages: 1 }, "The next event-loop turn must run after the first batch and before the second");
  await Promise.all([allVisited.promise, tail]);
  assert.deepEqual([...visited].sort(), keys.sort(), "No tied timestamp/principal/request-key entries may be skipped");
  assert.deepEqual(pages.map(page => page.length), [16, 16, 16, 3]);
  assert(pages.every(page => page.length <= batchSize && page.every(row => !Object.hasOwn(row, "request_json"))),
    "Each indexed queue read must remain a bounded, narrow projection");
  const scannedKeys = pages.flatMap(page => page.map(row => commandKey(row.principal_id as string, row.request_key as string)));
  assert.equal(new Set(scannedKeys).size, total, "A single keyset pass must not repeat commands");
  assert.equal(query("SELECT status FROM commands WHERE principal_id=? AND request_key=?", ["charlie", "same-16"])[0]!.status, "applied");
  assert.equal(query("SELECT count(*) n FROM commands WHERE status=?", ["pending"])[0]!.n, total - 1);
  assert.equal(query("SELECT count(*) n FROM runs")[0]!.n, 1, "The ready tail is admitted exactly once while earlier commands keep waiting");
});
