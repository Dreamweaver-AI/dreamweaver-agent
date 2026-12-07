import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication, type StaticCredential } from "../src/message/index.js";

test("T20 a newly added long principal negotiates a stable handshake without changing another Session", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-replaced-principal-"));
  const principalID = "长".repeat(750_000);
  const entry = (token: string, id: string): StaticCredential => ({ token, grant: { principalID: id, roles: ["client"], operations: [], definitions: [] } });
  const auth = new StaticAuthentication([entry("old-token", "alice")]);
  const service = await startCoordinator({ databasePath: join(directory, "db.sqlite"), authentication: auth });
  t.after(async () => { await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const old = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "old-token" });
  t.after(async () => { await old.close(); });
  const original = await old.getInfo();
  auth.replace([entry("old-token", "alice"), entry("new-token", principalID)]);
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "new-token" });
  t.after(async () => { await session.close(); });
  assert.equal(session.binding.principalID, principalID);
  assert.equal((await old.getInfo()).maxResponseBytes, original.maxResponseBytes);
  await assert.rejects(session.getInfo(), error => error instanceof HarnessError && error.info.code === "LIMIT_EXCEEDED");
  const request = (requestID: string) => JSON.stringify({ protocolVersion: "harness/1", requestID, binding: null, method: "session.getInfo", params: {} });
  const call = async (id: string) => {
    const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer new-token" }, body: request(id) });
    const bytes = await response.text();
    return { status: response.status, header: response.headers.get("harness-max-response-bytes"), bytes: Buffer.byteLength(bytes), body: JSON.parse(bytes) };
  };
  const first = await call("first");
  const second = await call("second-request-id");
  const escapedID = await call("\u0001".repeat(150_000));
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(second.body.ok, true);
  assert.equal(first.header, String(first.body.result.maxResponseBytes));
  assert.equal(first.body.result.maxResponseBytes, second.body.result.maxResponseBytes);
  assert.equal(escapedID.body.ok, true);
  assert.equal(escapedID.body.result.maxResponseBytes, first.body.result.maxResponseBytes);
  assert(first.bytes <= first.body.result.maxResponseBytes);
  assert(escapedID.bytes <= first.body.result.maxResponseBytes);
  assert.equal((await old.getInfo()).maxResponseBytes, original.maxResponseBytes);
  t.diagnostic(JSON.stringify({ principalBytes: Buffer.byteLength(principalID), priorResponseBytes: original.maxResponseBytes,
    negotiatedResponseBytes: first.body.result.maxResponseBytes, handshakeBytes: first.bytes, existingSession: "unchanged", longBinding: "LIMIT_EXCEEDED" }));
});

test("T20 an added principal whose binding fits the request limit also completes its handshake", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-replaced-small-response-"));
  const principalID = "a".repeat(6_000);
  const entry = (token: string, id: string): StaticCredential => ({ token, grant: { principalID: id, roles: ["client"], operations: [], definitions: [] } });
  const auth = new StaticAuthentication([entry("old-token", "alice")]);
  const service = await startCoordinator({ databasePath: join(directory, "db.sqlite"), authentication: auth,
    limits: { maxPayloadBytes: 100_000, maxResponseBytes: 1_024 } });
  t.after(async () => { await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const old = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "old-token" });
  t.after(async () => { await old.close(); });
  const previous = await old.getInfo();
  auth.replace([entry("old-token", "alice"), entry("new-token", principalID)]);
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "new-token" });
  t.after(async () => { await session.close(); });
  assert.equal((await session.getInfo()).principalID, principalID);
  assert.equal((await old.getInfo()).maxResponseBytes, previous.maxResponseBytes);
});
