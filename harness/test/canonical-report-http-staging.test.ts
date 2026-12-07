import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalJsonChunks } from "../src/contract/index.js";
import { CanonicalFragmentSender } from "../src/message/canonical-fragment-sender.js";
import { CanonicalReportStaging } from "../src/message/canonical-report-staging.js";
import { startRPCServer, StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore, ValueStore } from "../src/persistence/index.js";

test("private HTTP report staging resumes the same report after coordinator restart and a lost final acknowledgement", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-report-http-staging-")), path = join(directory, "store.sqlite");
  const grant = { principalID: "worker", roles: ["worker" as const], operations: [], nodeIDs: ["node-a"], nodeOperations: ["report" as const], definitions: [] };
  const auth = new StaticAuthentication([{ token: "token", grant }]);
  let store = new SQLiteStore(path);
  const start = () => startRPCServer({ reportStaging: new CanonicalReportStaging(new ValueStore(store, 1_000_000), 1_000_000),
    authentication: auth, assertAuthority: () => store.assertAuthority(), handle() { throw new Error("unused"); },
    domainInfo: { domainID: store.domainID, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
      defaultLimits: { maxDepth: 16, maxActions: 10, maxFrames: 10, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
      maxPayloadBytes: 4096, maxValueBytes: 1024, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 } });
  let service = await start();
  let dropFinal = true;
  const proxy = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === "string" && name !== "host" && name !== "content-length") headers[name] = value;
    const response = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body });
    const received = Buffer.from(await response.arrayBuffer());
    if (dropFinal && Number(headers["harness-fragment-offset"]) + body.length === Number(headers["harness-fragment-total"]) && response.ok) {
      dropFinal = false; outgoing.destroy(); return;
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)); outgoing.end(received);
  })().catch(error => outgoing.destroy(error)); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  t.after(async () => { proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); await service.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const report = { payload: { kind: "succeeded", value: "界😀".repeat(20_000) }, evidence: { receipt: "provider" }, measurements: [] };
  const sender = await CanonicalFragmentSender.create(canonicalJsonChunks(report), 1_000_000, "http-original-report");
  const post = (part: ReturnType<CanonicalFragmentSender["fragment"]>, token = "token") => fetch(`http://127.0.0.1:${address.port}/v4/report-fragment`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "harness-fragment-version": "4", "harness-node-id": "node-a",
      "harness-transfer-id": part.transferID, "harness-fragment-offset": String(part.offset), "harness-fragment-total": String(part.total), "harness-fragment-sha256": part.digest }, body: Uint8Array.from(part.bytes) });
  const first = sender.fragment(0), initial = await post(first);
  assert.deepEqual(await initial.json(), { version: 4, transferID: first.transferID, nextOffset: 65_536, sealed: false });
  assert.equal(store.query("SELECT count(*) n FROM value_references")[0]!.n, 0);
  auth.replace([{ token: "token", grant: { ...grant, nodeOperations: [] } }]);
  assert.equal((await post(first)).status, 403);
  auth.replace([{ token: "token", grant }]);
  await service.close(); store.close(); store = new SQLiteStore(path); service = await start();
  assert.deepEqual(await (await post(first)).json(), { version: 4, transferID: first.transferID, nextOffset: 65_536, sealed: false });
  let last = first;
  for (let offset = 65_536; offset < sender.total; offset += 65_536) {
    last = sender.fragment(offset);
    if (offset + last.bytes.length < sender.total) {
      const response = await post(last); assert.equal(response.status, 200);
      assert.equal((await response.json() as { sealed: boolean }).sealed, false);
    } else await assert.rejects(post(last)); // Upstream sealed; the proxy drops its acknowledgement.
  }
  assert.deepEqual(await (await post(last)).json(), { version: 4, transferID: first.transferID, nextOffset: sender.total, sealed: true });
  assert.deepEqual(await (await post(first)).json(), { version: 4, transferID: first.transferID, nextOffset: 65_536, sealed: false });
  assert.equal(store.query("SELECT count(*) n FROM value_manifests WHERE state='sealed'")[0]!.n, 1);
  assert.equal(store.query("SELECT count(*) n FROM value_references")[0]!.n, 0);
});
