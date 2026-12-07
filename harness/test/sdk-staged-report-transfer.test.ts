import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AsyncReportSpool } from "../src/capacity/report-spool-async.js";
import type { SpoolSource } from "../src/capacity/report-spool.js";
import { connect, type NodeEnvironment } from "../src/message/client.js";
import { NODE_PROTOCOL_CAPABILITY } from "../src/message/node-protocol-version.js";
import type { HarnessNode } from "../src/contract/index.js";

test("SDK staged-report transport sends durable chunks, retries stable control, and updates only the final grant", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-sdk-staged-")), binding = { domainID: "domain", principalID: "worker" };
  const source: SpoolSource = { nodeID: "node-a", incarnation: "incarnation", runID: "run", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
    grant: { kind: "action", subjectID: "action", nodeID: "node-a", incarnation: "incarnation", workerPrincipalID: "worker", epoch: 1, expiresAt: 8000, attemptID: "attempt", attemptNumber: 1 } };
  const spool = new AsyncReportSpool(directory, 500_000, binding, "node-a");
  await spool.validate(binding, "node-a"); const key = await spool.reserve(source, 250_000);
  await spool.save(key, source, { kind: "report", value: { payload: { kind: "succeeded", value: "界😀".repeat(20_000) }, evidence: null, measurements: [] } });
  const seen = new Map<string, Map<number, Buffer>>(), ids = new Set<string>(), finalExpiries: number[] = [];
  let firstControl = "", drop = true;
  const server = createServer((incoming, outgoing) => { void (async () => {
    const parts: Buffer[] = []; for await (const part of incoming) parts.push(Buffer.from(part)); const body = Buffer.concat(parts);
    if (incoming.url === "/v1/rpc") {
      const request = JSON.parse(body.toString());
      const info = { ...binding, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
        defaultLimits: { maxDepth: 16, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
        maxPayloadBytes: 4096, maxValueBytes: 250_000, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 };
      outgoing.writeHead(200, { "content-type": "application/json", "harness-node-capability": NODE_PROTOCOL_CAPABILITY, "harness-report-transfer-version": "4" });
      outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: request.requestID, binding, ok: true, result: info })); return;
    }
    const id = String(incoming.headers["harness-transfer-id"]), offset = Number(incoming.headers["harness-fragment-offset"]), total = Number(incoming.headers["harness-fragment-total"]);
    const route = incoming.url!, frames = seen.get(route) ?? new Map<number, Buffer>(); seen.set(route, frames); ids.add(id);
    if (frames.has(offset)) assert.deepEqual(frames.get(offset), body); else frames.set(offset, body);
    const final = offset + body.length === total;
    if (route === "/v4/report-control-fragment" && final) {
      const raw = Buffer.concat([...frames.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value)).toString("utf8");
      if (firstControl) assert.equal(raw, firstControl); else firstControl = raw;
    }
    if (route === "/v4/bound-report-fragment" && final) {
      finalExpiries.push(Number(incoming.headers["harness-node-report-expires-at"]));
      const complete = Buffer.concat([...frames.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value));
      assert.equal(createHash("sha256").update(complete).digest("hex"), incoming.headers["harness-fragment-sha256"]);
      if (drop) { drop = false; outgoing.destroy(); return; }
    }
    const keyName = route === "/v4/report-control-fragment" ? "bound" : "stored";
    outgoing.writeHead(200, { "content-type": "application/json" });
    outgoing.end(JSON.stringify({ version: 4, transferID: id, nextOffset: offset + body.length, [keyName]: final }));
  })().catch(error => outgoing.destroy(error)); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await spool.close(); rmSync(directory, { recursive: true, force: true }); });
  const address = server.address(); assert(address && typeof address !== "string");
  let environment!: NodeEnvironment;
  const session = await connect({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "token" }, (_options, value) => {
    environment = value; return { stop: async () => ({ stopped: true, remainingRunIDs: [], remainingActionIDs: [] }) } as unknown as HarnessNode;
  });
  session.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  const { runID: _runID, ...original } = source; let expiry = 9000;
  try {
    assert(environment.sendStagedReport);
    await assert.rejects(environment.sendStagedReport(original, await spool.chunks(key), () => ({ grant: { ...source.grant, expiresAt: expiry }, observationOnly: false })),
      (error: unknown) => !!error && typeof error === "object" && "info" in error && (error.info as { disposition?: string }).disposition === "uncertain");
    expiry = 10_000;
    assert.deepEqual(await environment.sendStagedReport(original, await spool.chunks(key), () => ({ grant: { ...source.grant, expiresAt: expiry }, observationOnly: false })), { stored: true });
    assert.equal(ids.size, 1); assert.deepEqual(finalExpiries, [9000, 10_000]);
    const control = JSON.parse(firstControl); assert.equal(control.request.params.grant.expiresAt, 8000);
    assert.equal(control.request.params.attemptID, source.attemptID); assert.equal(control.request.params.report.value, null);
  } finally { await session.close(); }
});
