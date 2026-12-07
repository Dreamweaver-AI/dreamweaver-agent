import assert from "node:assert/strict";
import { test } from "node:test";
import { ReportTransferConcurrency } from "../src/message/report-transfer-concurrency.js";
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CanonicalReportStaging } from "../src/message/canonical-report-staging.js";
import { BoundReportTransfer } from "../src/message/bound-report-transfer.js";
import { startRPCServer, StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore, ValueStore, ReportTransferBindings } from "../src/persistence/index.js";

test("report transfer admission limits total active and queued work, including failures", async () => {
  const gate = new ReportTransferConcurrency(1, 1);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const order: number[] = [];
  const first = gate.run(async () => { order.push(1); await hold; throw new Error("injected"); });
  const rejected = assert.rejects(first, /injected/);
  const second = gate.run(async () => { order.push(2); return 42; });
  await assert.rejects(gate.run(async () => 3), (error: unknown) => (error as { info?: { code?: string } }).info?.code === "LIMIT_EXCEEDED");
  assert.deepEqual(order, [1]); release(); await rejected;
  assert.equal(await second, 42); assert.deepEqual(order, [1, 2]);
  assert.equal(await gate.run(async () => 4), 4);
  assert.throws(() => new ReportTransferConcurrency(0, 1));
});

test("v4 HTTP admission rejects overload before buffering another frame", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-http-admission-"));
  const store = new SQLiteStore(join(directory, "db")), values = new ValueStore(store, 1_000_000), gate = new ReportTransferConcurrency(1, 0);
  const impossible = () => { throw new Error("unexpected transfer operation"); };
  const bound = new BoundReportTransfer(values, new ReportTransferBindings(store, values), { prepare: impossible, preparePublished: impossible, publish: impossible }, gate);
  const auth = new StaticAuthentication([{ token: "token", grant: { principalID: "worker", roles: ["worker"], operations: [], nodeIDs: ["node"], nodeOperations: ["report"], definitions: [] } }]);
  const service = await startRPCServer({ authentication: auth, assertAuthority: () => store.assertAuthority(), handle: impossible,
    reportStaging: new CanonicalReportStaging(values, 1_000_000, gate), boundReportTransfer: bound, authorizeStagedWorker() {},
    domainInfo: { domainID: store.domainID, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
      defaultLimits: { maxDepth: 16, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
      maxPayloadBytes: 4096, maxValueBytes: 1024, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 } });
  const headers = { authorization: "Bearer token", "content-type": "application/octet-stream", "harness-fragment-version": "4",
    "harness-node-hash": "a".repeat(64), "harness-transfer-id": "transfer", "harness-fragment-offset": "0",
    "harness-fragment-total": "65536", "harness-fragment-sha256": "a".repeat(64) };
  let started!: () => void; const startedPromise = new Promise<void>(resolve => { started = resolve; });
  const held = request(`${service.endpoint}/v4/report-control-fragment`, { method: "POST", headers: { ...headers, "content-length": "65536" } });
  held.on("error", () => {}); held.on("socket", socket => socket.once("connect", started)); held.write(Buffer.alloc(1));
  t.after(async () => { held.destroy(); await service.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  await startedPromise;
  // Give the server's request callback an opportunity to enter readBody.
  await new Promise<void>(resolve => setTimeout(resolve, 30));
  const response = await fetch(`${service.endpoint}/v4/report-control-fragment`, { method: "POST", headers, body: Buffer.alloc(1) });
  assert.equal(response.status, 429); const body = await response.json() as { error: { code: string; disposition: string } };
  assert.equal(body.error.code, "LIMIT_EXCEEDED");
  assert.equal(body.error.disposition, "uncertain", "an earlier attempt may have committed before a lost ACK");
});
