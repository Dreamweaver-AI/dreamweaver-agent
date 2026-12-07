import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication, type StaticCredential } from "../src/message/index.js";

const rejected = (code: string) => (error: unknown) => error instanceof HarnessError && error.info.code === code;

test("T20 explicitly raised payload limit supports long bindings without bypassing authentication or the body limit", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-principal-payload-"));
  const principalID = "a".repeat(2_200_000);
  const entry = (token: string, id: string): StaticCredential => ({ token, grant: { principalID: id, roles: ["client"], operations: [], definitions: [] } });
  const auth = new StaticAuthentication([entry("long-token", principalID), entry("short-token", "bob")]);
  const service = await startCoordinator({ databasePath: join(directory, "db.sqlite"), authentication: auth,
    limits: { maxResponseBytes: 8_388_608, maxPayloadBytes: 4_194_304 } });
  t.after(async () => { await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const long = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "long-token" });
  const short = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "short-token" });
  t.after(async () => { await long.close(); await short.close(); });
  const info = await long.getInfo();
  assert.equal(info.principalID, principalID);
  assert.equal(info.maxPayloadBytes, 4_194_304);
  assert.equal((await short.getInfo()).principalID, "bob");

  const headers = { "content-type": "application/json", authorization: "Bearer short-token" };
  const request = (requestID: string) => JSON.stringify({ protocolVersion: "harness/1", requestID, binding: long.binding, method: "session.getInfo", params: {} });
  const forged = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers, body: request("forged") });
  assert.equal((await forged.json() as { error: { code: string } }).error.code, "SESSION_MISMATCH");
  const oversized = request("x".repeat(2_100_000));
  assert(Buffer.byteLength(oversized) > info.maxPayloadBytes);
  const tooLarge = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers, body: oversized });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json() as { error: { code: string } }).error.code, "LIMIT_EXCEEDED");

  auth.replace([entry("long-token", "mallory"), entry("short-token", "bob")]);
  await assert.rejects(long.getInfo(), rejected("SESSION_MISMATCH"));
  assert.equal((await short.getInfo()).principalID, "bob");
  t.diagnostic(JSON.stringify({ principalBytes: Buffer.byteLength(principalID), maxPayloadBytes: info.maxPayloadBytes,
    forgedStatus: forged.status, oversizedBytes: Buffer.byteLength(oversized), oversizedStatus: tooLarge.status, replacement: "SESSION_MISMATCH" }));
});
