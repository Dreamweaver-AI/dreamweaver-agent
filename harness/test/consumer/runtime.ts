import assert from "node:assert/strict";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";

const endpoint = process.argv[2];
assert(endpoint);
const session = await connectHarness({ endpoint, tokenProvider: () => "alice-token" });
assert.equal(session.binding.principalID, "alice");
const run = await session.client.getRun({ runID: "alice-root" });
assert.deepEqual(run.input, { message: "persisted alice-root" });
assert.equal((await session.client.getAction({ actionID: "alice-action" })).checkpoint.revision, 1);
assert.equal((await session.client.getCommand({ requestKey: "submit-shared" }))?.operation, "submit");
await assert.rejects(session.client.getRun({ runID: "bob-root" }), error => error instanceof HarnessError && error.info.code === "FORBIDDEN");
assert.deepEqual(await session.close(), { stopped: true, remainingRunIDs: [], remainingActionIDs: [] });
await assert.rejects(import("@dreamweaver_ai/agent/harness/persistence"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
process.stdout.write(JSON.stringify({ consumer: "@dreamweaver_ai/agent/harness", consumerProject: process.cwd(), privatePathsBlocked: true,
  runID: run.id, principalID: session.binding.principalID, pid: process.pid }));
