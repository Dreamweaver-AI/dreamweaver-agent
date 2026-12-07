import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";

const uncertain = (error: unknown) => error instanceof HarnessError && error.info.code === "TRANSPORT_UNCERTAIN";

test("T20 handshake budget header is validated and agrees with DomainInfo", async t => {
  let header: string | undefined;
  let padding = 0;
  let resultLimit = 8192;
  let rejection = false;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => {
      const input = JSON.parse(Buffer.concat(chunks).toString());
      const binding = { domainID: "domain", principalID: "alice中" };
      const result = { ...binding, protocolVersion: "harness/1", defaultLimits: { maxDepth: 16, maxActions: 1000, maxFrames: 1000,
        maxExecutionsPerAction: 3, defaultWaitTimeoutMs: null }, maxPayloadBytes: 1048576, maxValueBytes: 262144,
        maxFrameBytes: 1048576, maxResponseBytes: resultLimit, maxPageSize: 100, idempotencyRetention: "until-domain-reset" };
      response.writeHead(200, { "content-type": "application/json", ...(header === undefined ? {} : { "harness-max-response-bytes": header }) });
      const envelope = rejection ? { protocolVersion: "harness/1", requestID: input.requestID, binding, ok: false,
        error: { code: "STATE_CONFLICT", message: "rejected", details: null, disposition: "rejected", retryAfterMs: null } }
        : { protocolVersion: "harness/1", requestID: input.requestID, binding, ok: true, result };
      const body = Buffer.from(JSON.stringify(envelope) + " ".repeat(padding));
      const split = body.indexOf(Buffer.from("中")) + 1;
      response.write(body.subarray(0, split));
      response.end(body.subarray(split));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const options = { endpoint: `http://127.0.0.1:${address.port}`, tokenProvider: () => "token" };

  // Legacy peers with no header continue to work within the original cap.
  const legacy = await connectHarness(options);
  await legacy.close();
  padding = 4_194_304;
  resultLimit = 8_388_608;
  await assert.rejects(connectHarness(options), uncertain, "legacy peers retain the original initial bound");
  padding = 0;
  resultLimit = 8192;
  header = "8192";
  const session = await connectHarness(options);
  await session.close();
  for (const invalid of ["0", "-1", "1e6", "9007199254740992", "8191", "8192, 8192", "128"]) {
    header = invalid;
    await assert.rejects(connectHarness(options), uncertain, `invalid, mismatched or exceeded budget ${invalid}`);
  }
  header = "8192";
  rejection = true;
  await assert.rejects(connectHarness(options), uncertain, "an error response cannot advertise a handshake budget");
  rejection = false;

  // An established session retains the budget negotiated at connection time.
  header = "4096";
  resultLimit = 4096;
  const fixed = await connectHarness(options);
  header = "8192";
  resultLimit = 8192;
  padding = 5000;
  await assert.rejects(fixed.getInfo(), uncertain);
  await fixed.close();
});
