import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { nodeCredentials } from "./fixtures/node.js";

test("T20 a new authenticated principal after startup can negotiate and use its session", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-dynamic-principal-"));
  const entries = nodeCredentials();
  const authentication = new StaticAuthentication(entries);
  const service = await startCoordinator({ databasePath: join(directory, "coordinator.sqlite"), authentication, limits: { maxResponseBytes: 8000 } });
  const first = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  t.after(async () => { await first.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  const prior = await first.getInfo();
  const principalID = `new-${"界".repeat(4000)}`;
  const fresh = structuredClone(entries[0]!);
  fresh.token = "new-client-token";
  fresh.grant.principalID = principalID;
  authentication.replace([...entries, fresh]);
  let second: Awaited<ReturnType<typeof connectHarness>> | undefined, failure: unknown;
  try { second = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "new-client-token" }); }
  catch (error) { failure = error; }
  t.diagnostic(JSON.stringify({ previousMaxResponseBytes: prior.maxResponseBytes, maxPayloadBytes: prior.maxPayloadBytes,
    principalBytes: Buffer.byteLength(principalID), replacementAccepted: true,
    handshake: failure instanceof HarnessError ? failure.info : failure === undefined ? "success" : String(failure) }));
  try {
    assert.equal(failure, undefined);
    assert(second);
    assert.equal((await second.getInfo()).principalID, principalID);
    assert.equal((await first.getInfo()).maxResponseBytes, prior.maxResponseBytes);
  } finally { await second?.close(); }
});
