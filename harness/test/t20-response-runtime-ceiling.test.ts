import assert from "node:assert/strict";
import { constants } from "node:buffer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { nodeCredentials } from "./fixtures/node.js";

test("T20 refuses an unrepresentable response budget before claiming coordinator authority", async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-t20-runtime-ceiling-"));
  const databasePath = join(directory, "coordinator.sqlite");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  await assert.rejects(startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    limits: { maxResponseBytes: constants.MAX_STRING_LENGTH + 1 } }),
  (error: unknown) => !!error && typeof error === "object" && "info" in error
    && (error.info as { code?: string; disposition?: string }).code === "INVALID_ARGUMENT"
    && (error.info as { disposition?: string }).disposition === "rejected");
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  try { assert.equal(observer.query("SELECT coordinator_epoch FROM domain WHERE singleton=1")[0]!.coordinator_epoch, 0); }
  finally { observer.close(); }
});
