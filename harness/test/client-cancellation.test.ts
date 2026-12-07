import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { test, type TestContext } from "node:test";
// Use the source facade, rather than an old dist build.
import { connectHarness, HarnessError, type CallOptions, type DomainInfo, type ErrorCode, type RPCRequest } from "../src/index.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(accept => { resolve = accept; }), resolve: (value: T) => resolve(value) };
}
const binding = { domainID: "cancellation-test-domain", principalID: "alice" };
const info: DomainInfo = {
  ...binding, protocolVersion: "harness/1", idempotencyRetention: "until-domain-reset",
  defaultLimits: { maxDepth: 4, maxActions: 20, maxFrames: 20, maxExecutionsPerAction: 2, defaultWaitTimeoutMs: null },
  maxPayloadBytes: 1_048_576, maxValueBytes: 262_144, maxFrameBytes: 1_048_576,
  maxResponseBytes: 4_194_304, maxPageSize: 100,
};
const error = (code: ErrorCode, disposition: "rejected" | "uncertain") => (value: unknown): boolean => {
  assert(value instanceof HarnessError);
  assert.equal(value.info.code, code);
  assert.equal(value.info.disposition, disposition);
  return true;
};

async function setup(t: TestContext, tokenProvider: () => string | Promise<string> = () => "fixture-token") {
  const query = deferred<{ request: RPCRequest; response: ServerResponse }>();
  let businessRequests = 0;
  const server = createServer(async (incoming, response) => {
    let source = "";
    for await (const chunk of incoming) source += chunk;
    const request = JSON.parse(source) as RPCRequest;
    if (request.binding === null) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ protocolVersion: "harness/1", requestID: request.requestID, binding, ok: true, result: info }));
      return;
    }
    businessRequests++;
    query.resolve({ request, response });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const session = await connectHarness({ endpoint: `http://127.0.0.1:${address.port}`, tokenProvider });
  t.after(async () => {
    await session.close(); server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(failure => failure ? reject(failure) : resolve()));
  });
  return {
    session, arrived: query.promise, requests: () => businessRequests,
    async respond(kind: "success" | "rejected" | "disconnect") {
      const { request, response } = await query.promise;
      if (kind === "disconnect") { response.destroy(); return; }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        protocolVersion: "harness/1", requestID: request.requestID, binding,
        ...(kind === "success" ? { ok: true, result: { kind: "agent", id: "echo", ref: null, revision: 0, evidence: null, updatedAt: null } }
          : { ok: false, error: { code: "NOT_FOUND", message: "Fixture rejection", disposition: "rejected", details: null, retryAfterMs: null } }),
      }));
    },
  };
}

for (const replacement of ["another signal", "undefined"] as const) {
  for (const outcome of ["success", "rejected", "disconnect", "close"] as const) {
    test(`reused options changed to ${replacement}: ${outcome} removes the original abort listener`, { timeout: 5_000 }, async t => {
      const fixture = await setup(t);
      const original = new AbortController(), next = new AbortController();
      const options: CallOptions = { signal: original.signal, timeoutMs: 4_000 };
      const pending = fixture.session.client.getVersion({ kind: "agent", id: "echo" }, options);
      const checked = outcome === "success" ? pending : assert.rejects(pending,
        outcome === "rejected" ? error("NOT_FOUND", "rejected") : error("TRANSPORT_UNCERTAIN", "uncertain"));
      await fixture.arrived;
      assert.equal(getEventListeners(original.signal, "abort").length, 1);
      options.signal = replacement === "another signal" ? next.signal : undefined;
      options.timeoutMs = 0;
      next.abort();
      assert.equal(getEventListeners(next.signal, "abort").length, 0);
      if (outcome === "close") await fixture.session.close();
      else await fixture.respond(outcome);
      const result = await checked;
      if (outcome === "success") assert.equal(result!.id, "echo");
      assert.equal(getEventListeners(original.signal, "abort").length, 0);
      assert.equal(getEventListeners(next.signal, "abort").length, 0);
      await fixture.session.close();
      assert.equal(getEventListeners(original.signal, "abort").length, 0);
    });
  }
  for (const cancellation of ["original abort", "close"] as const) {
    test(`credential provider pending with ${replacement}: ${cancellation} stays pre-send and cleans up`, { timeout: 5_000 }, async t => {
      const credentials = deferred<string>(), entered = deferred<void>();
      let providerCalls = 0;
      const fixture = await setup(t, () => {
        if (++providerCalls === 1) return "fixture-token";
        entered.resolve(); return credentials.promise;
      });
      const original = new AbortController(), next = new AbortController();
      const options: CallOptions = { signal: original.signal, timeoutMs: 4_000 };
      const pending = fixture.session.client.getVersion({ kind: "agent", id: "echo" }, options);
      const checked = assert.rejects(pending, error("CALL_ABORTED", "rejected"));
      await entered.promise;
      options.signal = replacement === "another signal" ? next.signal : undefined;
      options.timeoutMs = 0;
      next.abort();
      if (cancellation === "close") await fixture.session.close();
      else original.abort();
      await checked;
      assert.equal(getEventListeners(original.signal, "abort").length, 0);
      assert.equal(getEventListeners(next.signal, "abort").length, 0);
      credentials.resolve("fixture-token");
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(fixture.requests(), 0);
    });
  }
}

test("pre-aborted signal and zero timeout retain rejected pre-send classification", { timeout: 5_000 }, async t => {
  let providerCalls = 0;
  const fixture = await setup(t, () => { providerCalls++; return "fixture-token"; });
  const original = new AbortController(); original.abort();
  await assert.rejects(fixture.session.client.getVersion({ kind: "agent", id: "echo" }, { signal: original.signal }), error("CALL_ABORTED", "rejected"));
  await assert.rejects(fixture.session.client.getVersion({ kind: "agent", id: "echo" }, { timeoutMs: 0 }), error("CALL_ABORTED", "rejected"));
  assert.equal(providerCalls, 1);
  assert.equal(fixture.requests(), 0);
  assert.equal(getEventListeners(original.signal, "abort").length, 0);
});

test("signal and timeout are read once before credential and network work", { timeout: 5_000 }, async t => {
  const fixture = await setup(t);
  const original = new AbortController();
  let signalReads = 0, timeoutReads = 0;
  const options: CallOptions = {
    get signal() { signalReads++; return original.signal; },
    get timeoutMs() { return ++timeoutReads === 1 ? 4_000 : 0; },
  };
  const pending = fixture.session.client.getVersion({ kind: "agent", id: "echo" }, options);
  await fixture.arrived;
  await fixture.respond("success");
  assert.equal((await pending).id, "echo");
  assert.equal(signalReads, 1);
  assert.equal(timeoutReads, 1);
  assert.equal(getEventListeners(original.signal, "abort").length, 0);
});
