import assert from "node:assert/strict";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startRPCServer } from "../../src/message/server.js";
import { StaticAuthentication, type PrincipalGrant } from "../../src/message/index.js";
import { setWholeJsonLimitForTest } from "../../src/contract/json.js";
import { InternalCanonicalJsonDecoder as SDKCanonicalDecoder } from "../../../dist/harness/src/contract/json-stream.js";

test("SDK incrementally reads a 16 MiB fragmented response", { timeout: 120_000 }, async t => {
  const binding: PrincipalGrant = { principalID: "alice", roles: ["client"], operations: ["client.getVersion"], definitions: [{ kind: "agent", id: "agent" }] };
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 20 * 1024 * 1024, maxFrameBytes: 4096,
    maxResponseBytes: 65_536, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  const text = "x".repeat(16 * 1024 * 1024);
  const server = await startRPCServer({ domainInfo: info, authentication: new StaticAuthentication([{ token: "token", grant: binding }]),
    assertAuthority() {}, authorizeFragment() {}, handle() { return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: text, updatedAt: 1 }; } });
  t.after(() => server.close());
  const release = setWholeJsonLimitForTest(65_536); t.after(release);
  let chunks = 0; const write = SDKCanonicalDecoder.prototype.write;
  t.mock.method(SDKCanonicalDecoder.prototype, "write", function(this: SDKCanonicalDecoder, bytes: Uint8Array) { chunks++; return write.call(this, bytes); });
  const lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable();
  const session = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "token" });
  try {
    const started = performance.now(), result = await session.client.getVersion({ kind: "agent", id: "agent" });
    assert.equal(result.evidence, text); assert.ok(chunks > 1);
    lag.disable(); t.diagnostic(JSON.stringify({ bytes: text.length, chunks, durationMs: performance.now() - started,
      eventLoopMaxMs: lag.max / 1e6, eventLoopP99Ms: lag.percentile(99) / 1e6 }));
  } finally { await session.close(); }
});
