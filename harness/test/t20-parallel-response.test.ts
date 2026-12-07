import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { startRPCServer, StaticAuthentication } from "../src/message/index.js";

for (const scenario of ["out-of-order", "replayed-offset", "missing", "revoked-before-confirmation"] as const) {
  test(`T20 parallel response fragments: ${scenario}`, { timeout: 10000 }, async t => {
    const entries = [{ token: "token", grant: { principalID: "alice", roles: ["client" as const], operations: ["client.getVersion" as const],
      definitions: [{ kind: "agent" as const, id: "agent" }] } }];
    const auth = new StaticAuthentication(entries);
    const domainInfo = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
      maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 12000, maxFrameBytes: 4096,
      maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
    const value = "x".repeat(9000);
    const service = await startRPCServer({ domainInfo, authentication: auth, assertAuthority() {}, authorizeFragment() {},
      handle() { return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: value, updatedAt: 1 }; } });
    let release!: () => void; const later = new Promise<void>(resolve => { release = resolve; });
    let active = 0, maximum = 0; const emitted: number[] = [];
    const proxy = createServer((incoming, outgoing) => { void (async () => {
      let tracked = false;
      try {
        const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk)); const body = Buffer.concat(chunks);
        const parsed = JSON.parse(body.toString()) as { offset?: number; release?: boolean };
        const continuation = incoming.url === "/v2/response-fragment" && parsed.release !== true;
        if (continuation) { tracked = true; active++; maximum = Math.max(maximum, active); }
        if (scenario === "revoked-before-confirmation" && continuation && parsed.offset === 0) {
          const revoked = structuredClone(entries); revoked[0]!.grant.operations = []; auth.replace(revoked);
        }
        const headers: Record<string, string> = { "content-type": "application/json", authorization: incoming.headers.authorization! };
        for (const name of ["harness-fragment-version", "harness-fragment-limit"]) if (typeof incoming.headers[name] === "string") headers[name] = incoming.headers[name]!;
        const upstream = await fetch(`${service.endpoint}${incoming.url}`, { method: "POST", headers, body: Uint8Array.from(body) });
        const bytes = Buffer.from(await upstream.arrayBuffer());
        if (scenario === "out-of-order" && continuation && parsed.offset === 1024) await later;
        if (scenario === "out-of-order" && continuation && parsed.offset === 2048) release();
        if (scenario === "missing" && continuation && parsed.offset === 2048) { outgoing.destroy(); return; }
        const responseHeaders = Object.fromEntries(upstream.headers.entries());
        if (scenario === "replayed-offset" && continuation && parsed.offset === 2048) responseHeaders["harness-fragment-offset"] = "1024";
        if (continuation && parsed.offset !== undefined) emitted.push(parsed.offset);
        outgoing.writeHead(upstream.status, responseHeaders); outgoing.end(bytes);
      } catch { outgoing.destroy(); }
      finally { if (tracked) active--; }
    })(); });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    const address = proxy.address(); assert(address && typeof address !== "string");
    const session = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "token" });
    t.after(async () => { release(); await session.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); await service.close(); });
    const result = session.client.getVersion({ kind: "agent", id: "agent" });
    if (scenario === "out-of-order") {
      assert.equal((await result).evidence, value);
      assert(emitted.indexOf(2048) < emitted.indexOf(1024));
      assert(maximum > 1 && maximum <= 4);
      assert(emitted.includes(0), "assembled result must receive final authorization confirmation");
    } else {
      await assert.rejects(result, (error: unknown) => error instanceof HarnessError && error.info.code === "TRANSPORT_UNCERTAIN");
      assert(maximum <= 4);
    }
  });
}
