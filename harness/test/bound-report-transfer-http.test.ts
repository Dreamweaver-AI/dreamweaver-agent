import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJsonChunks, harnessError } from "../src/contract/index.js";
import { CanonicalFragmentSender } from "../src/message/canonical-fragment-sender.js";
import { CanonicalReportStaging } from "../src/message/canonical-report-staging.js";
import { BoundReportTransfer } from "../src/message/bound-report-transfer.js";
import { BoundReportTransferClient } from "../src/message/bound-report-transfer-client.js";
import { startRPCServer, StaticAuthentication } from "../src/message/index.js";
import { ReportTransferBindings, SQLiteStore, ValueStore, inspectVerifiedReport } from "../src/persistence/index.js";

test("private bound HTTP report transfer authenticates before content, resumes, and atomically publishes after final acknowledgement loss", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-bound-http-")), path = join(directory, "store.sqlite");
  const nodeID = "node".repeat(15_000);
  const grant = { principalID: "worker", roles: ["worker" as const], operations: [], nodeIDs: [nodeID], nodeOperations: ["report" as const], definitions: [] };
  const auth = new StaticAuthentication([{ token: "token", grant }]);
  let store = new SQLiteStore(path), validations = 0, publications = 0, fixedChecks = 0, longError = false, revokeDuringError = false, revokeAfterPublish = false, errorReads = 0;
  store.commit({ operationID: "fixture-source", kind: "fixture", subjectID: "source", request: {}, writes: [
    { sql: "INSERT INTO version_pointers(kind,id,version,revision,evidence_json,updated_at) VALUES(?,?,?,?,?,?)",
      params: ["agent", "source", "1", 1, { json: null }, 1], expectChanges: 1 }], evidence: null, result: null });
  const sourceGuard = { sql: "UPDATE version_pointers SET revision=revision+0 WHERE kind=? AND id=? AND revision=?", params: ["agent", "source", 1], expectChanges: 1 };
  const start = () => {
    const values = new ValueStore(store, 1_000_000), bindings = new ReportTransferBindings(store, values);
    const bound = new BoundReportTransfer(values, bindings, {
      prepare(source, principal, assertWorker) {
        assertWorker(); validations++;
        if (principal !== "worker" || source.nodeID !== nodeID || source.actionID !== "action" || source.attemptID !== "attempt"
            || source.assignmentID !== "attempt" || source.phase !== "execute" || source.grant.epoch !== 1) throw harnessError("FORBIDDEN", "Wrong source");
        return { owner: "fixed-action-attempt-execute", businessAuthorized: true, guards: [sourceGuard] };
      },
      preparePublished(source, principal, assertWorker) {
        assertWorker(); validations++;
        if (principal !== "worker" || source.nodeID !== nodeID || source.actionID !== "action" || source.attemptID !== "attempt"
            || source.assignmentID !== "attempt" || source.phase !== "execute" || source.grant.epoch !== 1) throw harnessError("FORBIDDEN", "Wrong source");
        const revision = store.query("SELECT revision FROM version_pointers WHERE kind='agent' AND id='source'")[0]!.revision as number;
        return { owner: "fixed-action-attempt-execute", businessAuthorized: true,
          guards: [{ ...sourceGuard, params: ["agent", "source", revision] }] };
      },
      async publish(params, ref, proof, transfer, principal, assertWorker) {
        assertWorker(); assert.equal(principal, "worker"); assert.equal(params.grant.expiresAt, 9000);
        assert.deepEqual(params.report, { kind: "report", value: null }); assert.ok(inspectVerifiedReport(store, ref, proof).valueBytes > 0);
        if (longError) throw harnessError("STATE_CONFLICT", "界".repeat(4000));
        publications++;
        store.commit({ operationID: "action.report.original", kind: "fixture.report", subjectID: "action",
          request: { reportID: ref.id, digest: ref.digest }, valuePublications: [ref],
          writes: [sourceGuard, bindings.publicationWrite(transfer.id, ref.id, transfer.sourceDigest, transfer.workerDigest)], evidence: null, result: { stored: true } });
        if (revokeAfterPublish) auth.replace([{ token: "token", grant: { ...grant, nodeOperations: [] } }]);
        return { stored: true };
      },
    });
    return startRPCServer({ reportStaging: new CanonicalReportStaging(values, 1_000_000), boundReportTransfer: bound,
      authorizeStagedWorker(nodeID, incarnation, current) {
        if (current.principalID !== "worker") throw harnessError("FORBIDDEN", "Worker changed");
        if (incarnation !== undefined) { assert.equal(nodeID, grant.nodeIDs[0]); assert.equal(incarnation, "incarnation"); fixedChecks++; }
      },
      authentication: auth, assertAuthority: () => store.assertAuthority(), handle() { throw new Error("unused"); },
      domainInfo: { domainID: store.domainID, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
        defaultLimits: { maxDepth: 16, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
        maxPayloadBytes: 4096, maxValueBytes: 1024, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 } });
  };
  let service = await start(), dropFinal = true;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string" && name !== "host" && name !== "content-length") headers[name] = value;
    if (incoming.url === "/v4/error-fragment" && JSON.parse(body.toString()).offset !== undefined) {
      errorReads++;
      if (revokeDuringError) { revokeDuringError = false; auth.replace([{ token: "token", grant: { ...grant, nodeOperations: [] } }]); }
    }
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    const responseBody = Buffer.from(await response.arrayBuffer());
    if (dropFinal && incoming.url === "/v4/bound-report-fragment" && Number(headers["harness-fragment-offset"]) + body.length === Number(headers["harness-fragment-total"]) && response.ok) {
      dropFinal = false; outgoing.destroy(); return;
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(responseBody);
  })().catch(error => outgoing.destroy(error)); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); await service.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const endpoint = `http://127.0.0.1:${address.port}`, transferID = "original-report";
  const transferClient = new BoundReportTransferClient(endpoint, () => "token", nodeID, { domainID: store.domainID, principalID: "worker" });
  const report = { kind: "report", value: { payload: { kind: "succeeded", value: "界😀".repeat(20_000) }, evidence: { receipt: "external" }, measurements: [] } };
  const reportSender = await CanonicalFragmentSender.create(canonicalJsonChunks(report), 1_000_000, transferID);
  const request = { protocolVersion: "harness/1", requestID: "original-request", binding: { domainID: store.domainID, principalID: "worker" }, method: "reportAction",
    params: { nodeID, incarnation: "incarnation", actionID: "action", attemptID: "attempt", assignmentID: "attempt", phase: "execute",
      grant: { kind: "action", subjectID: "action", nodeID, incarnation: "incarnation", workerPrincipalID: "worker", epoch: 1, expiresAt: 8000, attemptID: "attempt", attemptNumber: 1 },
      report: { kind: "report", value: null } } };
  const control = await CanonicalFragmentSender.create(canonicalJsonChunks({ request, transferID, length: reportSender.total, digest: reportSender.digest }), 1_000_000, transferID);
  const post = (route: string, part: ReturnType<CanonicalFragmentSender["fragment"]>, final = false) => fetch(`${endpoint}${route}`, { method: "POST", headers: {
    authorization: "Bearer token", "content-type": "application/octet-stream", "harness-fragment-version": "4", "harness-node-hash": createHash("sha256").update(JSON.stringify(nodeID)).digest("hex"),
    "harness-transfer-id": part.transferID, "harness-fragment-offset": String(part.offset), "harness-fragment-total": String(part.total), "harness-fragment-sha256": part.digest,
    ...(final ? { "harness-node-report-expires-at": "9000", "harness-node-report-observation-only": "0" } : {}),
  }, body: Uint8Array.from(part.bytes) });
  const firstReport = reportSender.fragment(0);
  assert.equal((await post("/v4/bound-report-fragment", firstReport)).status, 403, "body cannot precede source binding");
  const bindControl = async () => {
    let bound = false;
    for (let offset = 0; offset < control.total;) { const ack = await transferClient.control(control, offset); offset = ack.nextOffset; bound = ack.bound; }
    assert.equal(bound, true);
  };
  assert(control.total > 65_536, "long node identity must cross control frames");
  await bindControl();
  assert.equal((await post("/v4/bound-report-fragment", firstReport)).status, 200);
  auth.replace([{ token: "token", grant: { ...grant, nodeOperations: [] } }]);
  await assert.rejects(transferClient.report(reportSender, 0), (error: unknown) => !!error && typeof error === "object" && "info" in error
    && (error.info as { code?: string; disposition?: string }).code === "FORBIDDEN"
    && (error.info as { disposition?: string }).disposition === "rejected");
  auth.replace([{ token: "token", grant }]);
  await service.close(); store.close(); store = new SQLiteStore(path); service = await start();
  await bindControl();
  assert.equal((await post("/v4/bound-report-fragment", firstReport)).status, 200);
  let last = firstReport;
  for (let offset = 65_536; offset < reportSender.total; offset += 65_536) {
    last = reportSender.fragment(offset);
    if (offset + last.bytes.length === reportSender.total) await assert.rejects(transferClient.report(reportSender, offset, { expiresAt: 9000, observationOnly: false }),
      (error: unknown) => !!error && typeof error === "object" && "info" in error && (error.info as { disposition?: string }).disposition === "uncertain");
    else assert.equal((await post("/v4/bound-report-fragment", last)).status, 200);
  }
  assert.equal(store.query("SELECT count(*) n FROM history WHERE operation_id='action.report.original'")[0]!.n, 1);
  assert.equal(store.query("SELECT count(*) n FROM value_references WHERE operation_id='action.report.original'")[0]!.n, 1);
  assert.equal(store.query("SELECT state FROM report_transfer_bindings")[0]!.state, "published");
  store.commit({ operationID: "source-advanced", kind: "fixture.advance", subjectID: "source", request: {}, writes: [
    { sql: "UPDATE version_pointers SET revision=? WHERE kind=? AND id=? AND revision=?", params: [2, "agent", "source", 1], expectChanges: 1 }], evidence: null, result: null });
  await bindControl();
  const retry = await transferClient.report(reportSender, last.offset, { expiresAt: 9000, observationOnly: false });
  assert.equal(retry.stored, true);
  assert.equal(store.query("SELECT count(*) n FROM history WHERE operation_id='action.report.original'")[0]!.n, 1);
  assert(validations >= 5); assert(fixedChecks >= 5); assert.equal(publications, 2);
  revokeAfterPublish = true;
  await assert.rejects(transferClient.report(reportSender, last.offset, { expiresAt: 9000, observationOnly: false }),
    (error: unknown) => !!error && typeof error === "object" && "info" in error
      && (error.info as { disposition?: string }).disposition === "uncertain");
  revokeAfterPublish = false; auth.replace([{ token: "token", grant }]);
  assert.equal(store.query("SELECT count(*) n FROM history WHERE operation_id='action.report.original'")[0]!.n, 1);
  longError = true;
  await assert.rejects(transferClient.report(reportSender, last.offset, { expiresAt: 9000, observationOnly: false }),
    (error: unknown) => !!error && typeof error === "object" && "info" in error
      && (error.info as { code?: string; message?: string; disposition?: string }).code === "STATE_CONFLICT"
      && (error.info as { message?: string }).message === "界".repeat(4000)
      && (error.info as { disposition?: string }).disposition === "rejected");
  assert(errorReads > 2, "long errors require multiple reauthorized continuation reads");
  revokeDuringError = true;
  await assert.rejects(transferClient.report(reportSender, last.offset, { expiresAt: 9000, observationOnly: false }),
    (error: unknown) => !!error && typeof error === "object" && "info" in error
      && (error.info as { code?: string; disposition?: string }).code === "TRANSPORT_UNCERTAIN"
      && (error.info as { disposition?: string }).disposition === "uncertain");
  auth.replace([{ token: "token", grant }]);
});
