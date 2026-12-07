import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import { agentRef, eventually, nodeCredentials, nodesFixture, rejects } from "./fixtures/node.js";

async function fixture(t: TestContext) {
  const f = await nodesFixture(t);
  const credentials = nodeCredentials();
  credentials[0]!.grant.operations.push("client.getCommand", "client.getRunByRequestKey");
  f.auth.replace(credentials);
  return { ...f, credentials, get endpoint() { return f.endpoint; } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const request = (requestKey: string) => ({ requestKey, agent: agentRef, input: "valid input", config: null });
async function startNode(f: Fixture) {
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance(): never { throw new Error("T05 must not run advance"); } });
  await node.start();
  return node;
}
async function pending(f: Fixture, key: string) {
  await eventually(() => f.observer.query("SELECT status FROM commands WHERE request_key=?", [key])[0]?.status === "pending" || false,
    "durably registered pending submit");
}
function uncertain(result: { value: unknown } | { error: unknown }, code: string) {
  assert("error" in result, "an unavailable caller must not receive a success receipt");
  assert(result.error instanceof HarnessError);
  assert.equal(result.error.info.code, code);
  assert.equal(result.error.info.disposition, "uncertain");
}

test("T05 credential rotation leaves an in-flight pending submit uncertain and the refreshed caller recovers one Run", async t => {
  const f = await fixture(t);
  await (await startNode(f)).stop({ mode: "interrupt", timeoutMs: 500 });
  let token = "alice-token";
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => token }));
  const submitted = request("rotated-pending");
  const waiting = client.client.submit(submitted, { timeoutMs: 5_000 }).then(value => ({ value }), error => ({ error }));
  await pending(f, submitted.requestKey);
  token = "alice-refreshed-token";
  f.auth.replace(f.credentials.map(entry => entry.token === "alice-token" ? { ...entry, token } : entry));
  uncertain(await waiting, "UNAUTHENTICATED");
  assert.equal((await client.client.getCommand({ requestKey: submitted.requestKey }))?.status, "pending");
  await startNode(f);
  const receipt = await client.client.submit(submitted);
  const command = await client.client.getCommand({ requestKey: submitted.requestKey });
  assert.equal(command?.status, "applied");
  assert.deepEqual(command?.result, receipt);
  assert.deepEqual(await client.client.submit(submitted), receipt);
  assert.equal((await client.client.getRunByRequestKey({ requestKey: submitted.requestKey }))?.id, receipt.runID);
  assert.equal(f.observer.query("SELECT count(*) n FROM runs")[0]!.n, 1);
});

test("T05 takeover leaves an already pending old call uncertain and the replacement recovers one Run", async t => {
  const f = await fixture(t);
  await (await startNode(f)).stop({ mode: "interrupt", timeoutMs: 500 });
  const oldClient = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const submitted = request("takeover-pending");
  const waiting = oldClient.client.submit(submitted, { timeoutMs: 5_000 }).then(value => ({ value }), error => ({ error }));
  await pending(f, submitted.requestKey);
  await f.takeover();
  uncertain(await waiting, "EXECUTION_FENCED");
  const current = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  assert.equal((await current.client.getCommand({ requestKey: submitted.requestKey }))?.status, "pending");
  await startNode(f);
  const receipt = await current.client.submit(submitted);
  const command = await current.client.getCommand({ requestKey: submitted.requestKey });
  assert.equal(command?.status, "applied");
  assert.deepEqual(command?.result, receipt);
  assert.deepEqual(await current.client.submit(submitted), receipt);
  assert.equal((await current.client.getRunByRequestKey({ requestKey: submitted.requestKey }))?.id, receipt.runID);
  assert.equal(f.observer.query("SELECT count(*) n FROM runs")[0]!.n, 1);
});

test("T05 first unauthenticated requests and new requests to a fenced endpoint remain rejected without registering commands", async t => {
  const f = await fixture(t);
  let token = "alice-token";
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => token }));
  token = "invalid-token";
  await assert.rejects(client.client.submit(request("initial-unauthenticated")), rejects("UNAUTHENTICATED"));
  token = "alice-token";
  await f.takeover();
  await assert.rejects(client.client.submit(request("new-fenced-request")), rejects("EXECUTION_FENCED"));
  assert.equal(f.observer.query("SELECT count(*) n FROM commands")[0]!.n, 0);
  assert.equal(f.observer.query("SELECT count(*) n FROM runs")[0]!.n, 0);
});

test("T05 revoked access cannot reveal a pending command's rejection, but restored access replays its durable rejection", async t => {
  const f = await fixture(t);
  await (await startNode(f)).stop({ mode: "interrupt", timeoutMs: 500 });
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const submitted = request("revoked-pending");
  const waiting = client.client.submit(submitted, { timeoutMs: 5_000 }).then(value => ({ value }), error => ({ error }));
  await pending(f, submitted.requestKey);
  f.auth.replace(f.credentials.map(entry => entry.token === "alice-token"
    ? { ...entry, grant: { ...entry.grant, operations: entry.grant.operations.filter(operation => operation !== "client.submit") } }
    : entry));
  uncertain(await waiting, "FORBIDDEN");
  await eventually(() => f.observer.query("SELECT status FROM commands WHERE request_key=?", [submitted.requestKey])[0]?.status === "rejected" || false,
    "authoritative rejection after access revocation");
  f.auth.replace(f.credentials);
  const command = await client.client.getCommand({ requestKey: submitted.requestKey });
  assert.equal(command?.status, "rejected");
  assert.equal(command?.error?.code, "FORBIDDEN");
  assert.equal(command?.error?.disposition, "rejected");
  await assert.rejects(client.client.submit(submitted), rejects("FORBIDDEN"));
  assert.equal(f.observer.query("SELECT count(*) n FROM runs")[0]!.n, 0);
});
