import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startRPCServer } from "../src/message/server.js";
import { StaticAuthentication, authorizeDefinition, type StaticCredential } from "../src/message/index.js";
import { ResponseFragments } from "../src/message/response-fragments.js";
import type { RPCRequest } from "../src/contract/index.js";
import { harnessError } from "../src/contract/index.js";
import { canonicalJsonChunks } from "../src/contract/index.js";
import { createHash } from "node:crypto";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";
import { InternalCanonicalJsonDecoder as SDKCanonicalDecoder } from "../../dist/harness/src/contract/json-stream.js";

test("async public fragment authorization rechecks revoked grants before disclosure", async t => {
  const credential = (allowed: boolean): StaticCredential => ({ token: "token", grant: { principalID: "alice", roles: ["client"], operations: ["client.getVersion"],
    definitions: allowed ? [{ kind: "agent", id: "agent" }] : [] } });
  const auth = new StaticAuthentication([credential(true)]);
  let hold = false, entered!: () => void, release!: () => void;
  let enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let releasePromise = new Promise<void>(resolve => { release = resolve; });
  const server = await startRPCServer({ domainInfo: { domainID: "domain", protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
    defaultLimits: { maxDepth: 1, maxActions: 2, maxFrames: 2, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
    maxPayloadBytes: 4096, maxValueBytes: 12_000, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 },
    authentication: auth, assertAuthority() {},
    handle() { return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: "secret".repeat(1000), updatedAt: 1 }; },
    async authorizeFragment(_request, _result, principal) {
      authorizeDefinition(principal, "agent", "agent", "1");
      if (hold) { entered(); await releasePromise; }
    },
    authorizeFragmentFinal(_request, _result, principal) { authorizeDefinition(principal, "agent", "agent", "1"); },
    authorizeErrorFragment() {} });
  t.after(async () => { release(); await server.close(); });
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: "async-auth", binding: { domainID: "domain", principalID: "alice" }, method: "client.getVersion", params: { kind: "agent", id: "agent" } });
  const initial = await fetch(`${server.endpoint}/v1/rpc`, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json",
    "harness-fragment-version": "2", "harness-fragment-limit": "1024" }, body });
  const id = initial.headers.get("harness-fragment-id"); assert(id);
  const offset = (await initial.arrayBuffer()).byteLength;
  hold = true;
  const pending = fetch(`${server.endpoint}/v2/response-fragment`, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json" },
    body: JSON.stringify({ id, offset }) });
  await enteredPromise;
  auth.replace([credential(false)]); release();
  const denied = await pending;
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("harness-fragment-version"), null);
  assert.ok(!(await denied.text()).includes("secret"));
  auth.replace([credential(true)]);
  const replay = await fetch(`${server.endpoint}/v2/response-fragment`, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json" },
    body: JSON.stringify({ id, offset }) });
  assert.equal(replay.status, 403);
});

test("an error fragment is not disclosed if authorization is revoked while awaiting", async t => {
  const credential = (allowed: boolean): StaticCredential => ({ token: "token", grant: { principalID: "alice", roles: ["client"], operations: ["client.getVersion"],
    definitions: allowed ? [{ kind: "agent", id: "agent" }] : [] } });
  const auth = new StaticAuthentication([credential(true)]);
  let entered!: () => void, release!: () => void;
  const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const server = await startRPCServer({ domainInfo: { domainID: "domain", protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
    defaultLimits: { maxDepth: 1, maxActions: 2, maxFrames: 2, maxExecutionsPerAction: 1, defaultWaitTimeoutMs: null },
    maxPayloadBytes: 4096, maxValueBytes: 12_000, maxFrameBytes: 4096, maxResponseBytes: 1024, maxPageSize: 10 }, authentication: auth, assertAuthority() {},
    handle() { throw harnessError("STATE_CONFLICT", "unavailable", { privateDetail: "secret".repeat(1000) }); }, authorizeFragment() {},
    async authorizeErrorFragment(_request, _error, principal) { authorizeDefinition(principal, "agent", "agent", "1"); entered(); await gate; },
    authorizeErrorFragmentFinal(_request, _error, principal) { authorizeDefinition(principal, "agent", "agent", "1"); } });
  t.after(async () => { release(); await server.close(); });
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: "async-error", binding: { domainID: "domain", principalID: "alice" }, method: "client.getVersion", params: { kind: "agent", id: "agent" } });
  const pending = fetch(`${server.endpoint}/v1/rpc`, { method: "POST", headers: { authorization: "Bearer token", "content-type": "application/json",
    "harness-fragment-version": "2", "harness-fragment-limit": "1024" }, body });
  await held; auth.replace([credential(false)]); release();
  const response = await pending;
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("harness-fragment-version"), null);
  assert.ok(!(await response.text()).includes("secret"));
});

test("T20 negotiated response fragments preserve complete UTF-8 results and recheck each source", async t => {
  const entry = (token: string, principalID: string): StaticCredential => ({ token, grant: { principalID, roles: ["client"], operations: ["client.getVersion"],
    definitions: [{ kind: "agent", id: "agent" }] } });
  const auth = new StaticAuthentication([entry("alice-token", "alice"), entry("bob-token", "bob")]);
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 12000, maxFrameBytes: 4096,
    maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  let checks = 0;
  const options = { domainInfo: info, authentication: auth, assertAuthority() {},
    handle() { return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: "界".repeat(1800), updatedAt: 1 }; },
    authorizeFragment(_request: RPCRequest, _result: unknown, principal: StaticCredential["grant"]) { checks++; authorizeDefinition(principal, "agent", "agent", "1"); } };
  let server = await startRPCServer(options);
  t.after(async () => server.close());
  const headers = { "content-type": "application/json", authorization: "Bearer alice-token", "harness-fragment-version": "2", "harness-fragment-limit": "1024" };
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: "fixture", binding: { domainID: "domain", principalID: "alice" }, method: "client.getVersion", params: { kind: "agent", id: "agent" } });
  const legacy = await fetch(`${server.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" }, body });
  assert.equal(legacy.headers.get("harness-fragment-version"), null);
  assert.equal((await legacy.json() as { error: { code: string } }).error.code, "LIMIT_EXCEEDED");
  const initial = await fetch(`${server.endpoint}/v1/rpc`, { method: "POST", headers, body });
  const initialBytes = await initial.arrayBuffer(), id = initial.headers.get("harness-fragment-id"), total = Number(initial.headers.get("harness-fragment-total"));
  assert.equal(initial.headers.get("harness-fragment-version"), "2");
  assert(id); assert(initialBytes.byteLength <= 1024); assert(total > 1024);
  const continuation = (token: string) => fetch(`${server.endpoint}/v2/response-fragment`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ id, offset: initialBytes.byteLength }) });
  assert.equal((await continuation("bob-token")).status, 403);
  const first = await continuation("alice-token"), repeat = await continuation("alice-token");
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), Buffer.from(await repeat.arrayBuffer()));
  assert(checks >= 2);
  const revoked = entry("alice-token", "alice"); revoked.grant.operations = [];
  auth.replace([revoked, entry("bob-token", "bob")]);
  assert.equal((await continuation("alice-token")).status, 403);
  auth.replace([entry("alice-token", "alice"), entry("bob-token", "bob")]);
  assert.equal((await continuation("alice-token")).status, 403, "revocation retires the cached snapshot");
  let decodedChunks = 0; const decode = SDKCanonicalDecoder.prototype.write;
  t.mock.method(SDKCanonicalDecoder.prototype, "write", function(this: SDKCanonicalDecoder, bytes: Uint8Array) { decodedChunks++; return decode.call(this, bytes); });
  const session = await connectHarness({ endpoint: server.endpoint, tokenProvider: () => "alice-token" });
  try { assert.equal((await session.client.getVersion({ kind: "agent", id: "agent" })).evidence, "界".repeat(1800)); assert(decodedChunks > 1); }
  finally { await session.close(); }
  const pending = await fetch(`${server.endpoint}/v1/rpc`, { method: "POST", headers, body });
  const oldID = pending.headers.get("harness-fragment-id"); assert(oldID); await pending.arrayBuffer();
  await server.close(); server = await startRPCServer(options);
  const afterRestart = await fetch(`${server.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer alice-token" },
    body: JSON.stringify({ id: oldID, offset: 1024 }) });
  assert.equal(afterRestart.status, 403);
});

test("T20 fragment snapshots expire and explicit release removes them", t => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const cache = new ResponseFragments(); t.after(() => cache.close());
  const binding = { domainID: "domain", principalID: "alice" };
  const request = { protocolVersion: "harness/1" as const, requestID: "request", binding: null, method: "session.getInfo" as const, params: {} };
  const first = cache.create(binding, request, {}, "a".repeat(4000), 1024);
  assert(cache.get(first.id));
  cache.release(first.id); assert.equal(cache.get(first.id), undefined);
  const second = cache.create(binding, request, {}, "b".repeat(4000), 1024);
  now += 120_001;
  assert.equal(cache.get(second.id), undefined);
});

test("bounded response snapshot preserves canonical bytes across uneven fragment sizes", async t => {
  const cache = new ResponseFragments(); t.after(() => cache.close());
  const binding = { domainID: "domain", principalID: "alice" };
  const request = { protocolVersion: "harness/1" as const, requestID: "request", binding: null, method: "session.getInfo" as const, params: {} };
  const parts = canonicalJsonChunks({ text: "界😀".repeat(50_000) });
  let total = 0; const hash = createHash("sha256");
  for (const part of parts) { total += part.length; hash.update(part); }
  const first = await cache.createChunks(binding, request, {}, parts, total, 1003);
  assert.equal(first.total, total); assert.equal(first.digest, hash.digest("hex"));
  const entry = cache.get(first.id)!; const actual = createHash("sha256").update(first.bytes);
  for (let offset = first.bytes.length; offset < total; offset += 1003) actual.update(cache.read(first.id, entry, offset).bytes);
  assert.equal(actual.digest("hex"), first.digest);
  cache.release(first.id); assert.equal(cache.get(first.id), undefined);
  await assert.rejects(cache.createChunks(binding, request, {}, [Uint8Array.of(1)], 2, 1));
});

test("fragmented HTTP response avoids whole-document canonical encoding", async t => {
  const auth = new StaticAuthentication([{ token: "token", grant: { principalID: "alice", roles: ["client"], operations: ["client.getVersion"],
    definitions: [{ kind: "agent", id: "agent" }] } }]);
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 500_000, maxFrameBytes: 4096,
    maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  const server = await startRPCServer({ domainInfo: info, authentication: auth, assertAuthority() {}, authorizeFragment() {},
    handle() { return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: "界".repeat(70_000), updatedAt: 1 }; } });
  t.after(() => server.close());
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: "fixture", binding: { domainID: "domain", principalID: "alice" }, method: "client.getVersion", params: { kind: "agent", id: "agent" } });
  const release = setWholeJsonLimitForTest(65_536);
  try {
    const response = await fetch(`${server.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer token",
      "harness-fragment-version": "2", "harness-fragment-limit": "1024" }, body });
    assert.equal(response.status, 200); const id = response.headers.get("harness-fragment-id"), total = Number(response.headers.get("harness-fragment-total"));
    assert(id); assert.ok(total > 65_536);
    const chunks = [Buffer.from(await response.arrayBuffer())]; let offset = chunks[0]!.length;
    while (offset < total) {
      const next: Response = await fetch(`${server.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer token" },
        body: JSON.stringify({ id, offset }) });
      assert.equal(next.status, 200); const bytes = Buffer.from(await next.arrayBuffer()); chunks.push(bytes); offset += bytes.length;
    }
    const envelope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(envelope.result.evidence, "界".repeat(70_000));
  } finally { release(); }
});

test("response authorization is checked again after async snapshot creation", async t => {
  const credential: StaticCredential = { token: "token", grant: { principalID: "alice", roles: ["client"], operations: ["client.getVersion"],
    definitions: [{ kind: "agent", id: "agent" }] } };
  const auth = new StaticAuthentication([credential]);
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 1_000_000, maxFrameBytes: 4096,
    maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  const create = ResponseFragments.prototype.createChunks; let released = 0;
  const release = ResponseFragments.prototype.release;
  t.mock.method(ResponseFragments.prototype, "createChunks", async function(this: ResponseFragments, ...args: Parameters<ResponseFragments["createChunks"]>) {
    const pending = create.apply(this, args); auth.replace([]); return pending;
  });
  t.mock.method(ResponseFragments.prototype, "release", function(this: ResponseFragments, id: string) { released++; return release.call(this, id); });
  const server = await startRPCServer({ domainInfo: info, authentication: auth, assertAuthority() {}, authorizeFragment() {},
    handle() { return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: "x".repeat(800_000), updatedAt: 1 }; } });
  t.after(() => server.close());
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: "fixture", binding: { domainID: "domain", principalID: "alice" }, method: "client.getVersion", params: { kind: "agent", id: "agent" } });
  const response = await fetch(`${server.endpoint}/v1/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer token",
    "harness-fragment-version": "2", "harness-fragment-limit": "1024" }, body });
  assert.equal(response.status, 401); assert.equal(response.headers.get("harness-fragment-id"), null); assert.equal(released, 1);
});

test("SDK accepts legacy fragmented responses without the canonical marker", async t => {
  const binding = { domainID: "domain", principalID: "alice" }, id = "c001cafe-0000-4000-8000-000000000000";
  const info = { ...binding, protocolVersion: "harness/1", defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 10_000, maxFrameBytes: 4096,
    maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" };
  let snapshot = Buffer.alloc(0), digest = "";
  const server = createServer((incoming, outgoing) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (incoming.url === "/v1/rpc" && body.method === "session.getInfo") {
      outgoing.writeHead(200, { "content-type": "application/json", "harness-max-response-bytes": "1024" });
      outgoing.end(JSON.stringify({ protocolVersion: "harness/1", requestID: body.requestID, binding, ok: true, result: info })); return;
    }
    if (incoming.url === "/v1/rpc") {
      const encoded = JSON.stringify({ protocolVersion: "harness/1", requestID: body.requestID, binding, ok: true,
        result: { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: "界".repeat(2000), updatedAt: 1 } });
      snapshot = Buffer.from(encoded.replace('"revision":1', '"revision":1.0')); digest = createHash("sha256").update(snapshot).digest("hex");
    } else if (body.release) { outgoing.writeHead(204); outgoing.end(); return; }
    const offset = incoming.url === "/v1/rpc" ? 0 : Number(body.offset), part = snapshot.subarray(offset, Math.min(offset + 1024, snapshot.length));
    outgoing.writeHead(200, { "content-type": "application/octet-stream", "harness-fragment-version": "2", "harness-fragment-id": id,
      "harness-fragment-offset": String(offset), "harness-fragment-total": String(snapshot.length), "harness-fragment-sha256": digest });
    outgoing.end(part);
  })().catch(error => outgoing.destroy(error)); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert(address && typeof address !== "string");
  const session = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "token" });
  try { const result = await session.client.getVersion({ kind: "agent", id: "agent" }); assert.equal(result.revision, 1); assert.equal(result.evidence, "界".repeat(2000)); }
  finally { await session.close(); }
});

test("T20 exhausted fragment staging cannot mark a committed mutation rejected", async t => {
  const auth = new StaticAuthentication([{ token: "token", grant: { principalID: "alice", roles: ["client"],
    operations: ["client.getVersion", "client.submit"], definitions: [{ kind: "agent", id: "agent" }] } }]);
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 12000, maxFrameBytes: 4096,
    maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  let applied = 0;
  const service = await startRPCServer({ domainInfo: info, authentication: auth, assertAuthority() {}, authorizeFragment() {},
    handle(request) { if (request.method === "client.submit") { applied++; return { runID: "r".repeat(2000), acceptedAt: 1, agent: { id: "agent", version: "1" } }; }
      return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: "v".repeat(2000), updatedAt: 1 }; } });
  t.after(() => service.close());
  const headers = { "content-type": "application/json", authorization: "Bearer token", "harness-fragment-version": "2", "harness-fragment-limit": "1024" };
  const body = JSON.stringify({ protocolVersion: "harness/1", requestID: "fill", binding: { domainID: "domain", principalID: "alice" },
    method: "client.getVersion", params: { kind: "agent", id: "agent" } });
  let releasable = "";
  for (let i = 0; i < 128; i++) {
    const response = await fetch(`${service.endpoint}/v1/rpc`, { method: "POST", headers, body });
    const id = response.headers.get("harness-fragment-id"); assert(id); releasable ||= id;
    await response.arrayBuffer();
  }
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "token" });
  t.after(() => session.close());
  const input = { requestKey: "capacity-uncertain", agent: { id: "agent", version: "1" }, input: null, config: null };
  await assert.rejects(session.client.submit(input), (error: unknown) => error instanceof Error
    && (error as { info?: { code?: string; disposition?: string } }).info?.code === "LIMIT_EXCEEDED"
    && (error as { info?: { disposition?: string } }).info?.disposition === "uncertain");
  assert.equal(applied, 1);
  const release = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer token" },
    body: JSON.stringify({ id: releasable, release: true }) });
  assert.equal(release.status, 204);
  assert.equal((await session.client.submit({ ...input, requestKey: "after-release" })).runID.length, 2000);
  assert.equal(applied, 2);
});

test("T20 fragmented domain rejection preserves its original code, details and disposition", async t => {
  const auth = new StaticAuthentication([{ token: "token", grant: { principalID: "alice", roles: ["client"],
    operations: ["client.getVersion"], definitions: [{ kind: "agent", id: "agent" }] } }]);
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 12000, maxFrameBytes: 4096,
    maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  let checks = 0;
  const service = await startRPCServer({ domainInfo: info, authentication: auth, assertAuthority() {}, authorizeFragment() {},
    authorizeErrorFragment() { checks++; }, handle() { throw harnessError("VERSION_UNAVAILABLE", "The fixed version is unavailable", { detail: "界".repeat(1000) }); } });
  t.after(() => service.close());
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "token" });
  t.after(() => session.close());
  await assert.rejects(session.client.getVersion({ kind: "agent", id: "agent" }), (error: unknown) => {
    const info = (error as { info?: { code: string; disposition: string; details: { detail: string } } }).info;
    return info?.code === "VERSION_UNAVAILABLE" && info.disposition === "rejected" && info.details.detail === "界".repeat(1000);
  });
  assert(checks > 1);
});

test("T20 negotiated long bindings preserve successful and rejected RPC correlation", async t => {
  const principalID = "p".repeat(3000);
  const auth = new StaticAuthentication([{ token: "token", grant: { principalID, roles: ["client"],
    operations: ["client.getVersion", "client.getRun"], definitions: [{ kind: "agent", id: "agent" }] } }]);
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 12000, maxFrameBytes: 4096,
    maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  const service = await startRPCServer({ domainInfo: info, authentication: auth, assertAuthority() {}, authorizeFragment() {}, authorizeErrorFragment() {},
    handle(request) { if (request.method === "client.getRun") throw harnessError("NOT_FOUND", "Run not found");
      return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: "v".repeat(2000), updatedAt: 1 }; } });
  t.after(() => service.close());
  const session = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "token" });
  t.after(() => session.close());
  assert.equal((await session.client.getVersion({ kind: "agent", id: "agent" })).evidence, "v".repeat(2000));
  for (const [call, code] of [[() => session.client.getRun({ runID: "missing" }), "NOT_FOUND"],
    [() => session.client.getAction({ actionID: "missing" }), "FORBIDDEN"]] as const) {
    await assert.rejects(call(), (error: unknown) => (error as { info?: { code?: string; disposition?: string } }).info?.code === code
      && (error as { info?: { disposition?: string } }).info?.disposition === "rejected");
  }
});

test("T20 aborting a fragmented response releases its snapshot without returning partial success", async t => {
  const auth = new StaticAuthentication([{ token: "token", grant: { principalID: "alice", roles: ["client"],
    operations: ["client.getVersion"], definitions: [{ kind: "agent", id: "agent" }] } }]);
  const info = { domainID: "domain", protocolVersion: "harness/1" as const, defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
    maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 4096, maxValueBytes: 12000, maxFrameBytes: 4096,
    maxResponseBytes: 1024, maxPageSize: 100, idempotencyRetention: "until-domain-reset" as const };
  const service = await startRPCServer({ domainInfo: info, authentication: auth, assertAuthority() {}, authorizeFragment() {},
    handle() { return { kind: "agent", id: "agent", ref: { id: "agent", version: "1" }, revision: 1, evidence: "x".repeat(4000), updatedAt: 1 }; } });
  let entered!: () => void, allow!: () => void, released!: () => void, fragmentID = "";
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { allow = resolve; });
  const cleaned = new Promise<void>(resolve => { released = resolve; });
  const proxy = createServer((request, response) => { void (async () => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks), parsed = JSON.parse(body.toString());
    if (request.url === "/v2/response-fragment" && parsed.release !== true) { entered(); await barrier; }
    const headers: Record<string, string> = { "content-type": "application/json", authorization: request.headers.authorization! };
    for (const name of ["harness-fragment-version", "harness-fragment-limit"]) if (typeof request.headers[name] === "string") headers[name] = request.headers[name]!;
    const upstream = await fetch(`${service.endpoint}${request.url}`, { method: "POST", headers, body: Uint8Array.from(body) });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (upstream.headers.has("harness-fragment-id")) fragmentID = upstream.headers.get("harness-fragment-id")!;
    if (request.url === "/v2/response-fragment" && parsed.release === true) released();
    response.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries())); response.end(bytes);
  })().catch(() => response.destroy()); });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  const address = proxy.address(); assert(address && typeof address !== "string");
  const session = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "token" });
  t.after(async () => { allow(); await session.close(); proxy.closeAllConnections(); await new Promise<void>(resolve => proxy.close(() => resolve())); await service.close(); });
  const controller = new AbortController();
  const result = session.client.getVersion({ kind: "agent", id: "agent" }, { signal: controller.signal });
  await reached; controller.abort();
  await assert.rejects(result, (error: unknown) => (error as { info?: { code?: string } }).info?.code === "TRANSPORT_UNCERTAIN");
  await cleaned;
  assert(fragmentID);
  const stale = await fetch(`${service.endpoint}/v2/response-fragment`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer token" },
    body: JSON.stringify({ id: fragmentID, offset: 1024 }) });
  assert.equal(stale.status, 403);
});
