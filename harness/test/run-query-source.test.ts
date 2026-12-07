import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness, HarnessError, type Outcome } from "@dreamweaver_ai/agent/harness";
import { SQLiteStore } from "../src/persistence/index.js";
import { agentRef, eventually, nodeCredentials, nodesFixture } from "./fixtures/node.js";

for (const kind of ["succeeded", "failed"] as const) test(`Run result ${kind} reads only after authorization and rechecks after yielding`, { timeout: 10000 }, async t => {
  const f = await nodesFixture(t, undefined, { sessionTTLms: 60000, assignmentTTLms: 10000 });
  const credentials = nodeCredentials();
  credentials.push({ token: "other-token", grant: { principalID: "other", roles: ["client"], operations: ["client.getRun"], definitions: [{ kind: "agent", id: agentRef.id }] } });
  f.auth.replace(credentials);
  const worker = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "worker-token" }));
  const client = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "alice-token" }));
  const other = f.track(await connectHarness({ endpoint: f.endpoint, tokenProvider: () => "other-token" }));
  const value = "x".repeat(192_000);
  const outcome: Outcome = kind === "succeeded" ? { kind, value } : { kind, error: { code: "FAILED", message: "fixed failure", details: value } };
  const node = worker.createNode({ nodeID: "node-a", concurrency: { runs: 1, actions: 1 } });
  node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance() {
    return { kind: "complete", outcome, remainingActions: "cancel" };
  } });
  await node.start();
  const receipt = await client.client.submit({ requestKey: "large-result-read", agent: agentRef, input: null, config: null });
  await eventually(() => f.observer.query("SELECT id FROM runs WHERE id=? AND business_terminal=1", [receipt.runID])[0], "Run completion");
  await worker.close();
  let reads = 0;
  let interrupt: (() => void) | undefined;
  const query = SQLiteStore.prototype.query;
  t.mock.method(SQLiteStore.prototype, "query", function(this: SQLiteStore, ...args: Parameters<SQLiteStore["query"]>) {
    if (/FROM value_chunks\b/.test(args[0])) {
      reads++;
      if (interrupt) { const callback = interrupt; interrupt = undefined; setImmediate(callback); }
    }
    return query.apply(this, args);
  });
  await assert.rejects(other.client.getRun({ runID: receipt.runID }), error => error instanceof HarnessError && error.info.code === "FORBIDDEN");
  assert.equal(reads, 0, "authorization must use control metadata, without materializing result bytes");
  assert.deepEqual((await client.client.getRun({ runID: receipt.runID })).outcome, outcome);
  assert.equal(reads, 3, "a successful read materializes its source once");
  interrupt = () => f.auth.replace(credentials.map(credential => credential.token !== "alice-token" ? credential
    : { ...credential, grant: { ...credential.grant, operations: [] } }));
  await assert.rejects(client.client.getRun({ runID: receipt.runID }), error => error instanceof HarnessError && error.info.code === "FORBIDDEN");
  f.auth.replace(credentials);
  interrupt = () => { const replacement = new SQLiteStore(f.databasePath); replacement.close(); };
  await assert.rejects(client.client.getRun({ runID: receipt.runID }), error => error instanceof HarnessError && error.info.code === "EXECUTION_FENCED");
});
