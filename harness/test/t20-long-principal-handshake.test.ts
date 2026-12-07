import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";

test("T20 SDK handshake accepts a legal principal within the published response limit", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-long-principal-"));
  const principalID = "a".repeat(650_000);
  const authentication = new StaticAuthentication([{ token: "fixture-token", grant: { principalID, roles: ["client"], operations: [], definitions: [] } }]);
  const service = await startCoordinator({ databasePath: join(directory, "db.sqlite"), authentication });
  t.after(async () => { await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: "fixture-request", binding: null, method: "session.getInfo", params: {} });
  const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-token" }, body });
  const responseText = await response.text(), result = JSON.parse(responseText);
  assert.equal(response.status, 200); assert.equal(result.ok, true);
  const responseBytes = Buffer.byteLength(responseText, "utf8");
  assert(responseBytes > 1_048_576); assert(responseBytes < result.result.maxResponseBytes);
  let failure: unknown;
  try { const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "fixture-token" }); await session.close(); }
  catch (error) { failure = error; }
  t.diagnostic(JSON.stringify({ requestBytes: Buffer.byteLength(body, "utf8"), principalBytes: Buffer.byteLength(principalID, "utf8"), responseBytes,
    publishedMaxResponseBytes: result.result.maxResponseBytes, sdkInitialLimit: 4_194_304, sdkFailure: failure instanceof HarnessError ? failure.info : failure ?? null }));
  assert.equal(failure, undefined, "a response within the server's published limit must be usable by the SDK");
});
