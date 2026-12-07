import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { startCoordinator } from "../src/bootstrap.js";
import { StaticAuthentication } from "../src/message/index.js";
import { SQLiteStore } from "../src/persistence/index.js";
import { ExternalEffectStore } from "./fixtures/external-effects.js";
import { agentRef, eventually, nodeCredentials } from "./fixtures/node.js";

test("T20 an unisolated Capacity return is not written as a durable report", { timeout: 15000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-unisolated-spool-")), databasePath = join(directory, "db.sqlite"),
    spoolDirectory = join(directory, "node"), providerPath = join(directory, "provider.sqlite");
  const service = await startCoordinator({ databasePath, authentication: new StaticAuthentication(nodeCredentials()),
    node: { sessionTTLms: 10000, assignmentTTLms: 3000, heartbeatMs: 200, pollMs: 5 } });
  const observer = new SQLiteStore(databasePath, { readOnly: true });
  const client = await connectHarness({ endpoint: service.endpoint, tokenProvider: () => "alice-token" });
  const child = fork(fileURLToPath(new URL("./fixtures/t20-unisolated-spool-worker.ts", import.meta.url)), [service.endpoint, spoolDirectory, providerPath],
    { execArgv: ["--import", "tsx"], windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const events: any[] = []; child.on("message", message => events.push(message));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
    await client.close(); observer.close(); await service.close(); rmSync(directory, { recursive: true, force: true }); });
  await eventually(() => events.find(event => event.event === "ready") || false, "worker registered", 5000);
  const run = await client.client.submit({ requestKey: "unisolated-spool", agent: agentRef, input: null, config: null });
  const mutated = await eventually(() => events.find(event => event.event === "mutated") || false, "returned value mutated after failed isolation", 5000);
  await eventually(() => events.find(event => event.event === "error" && event.code === "INTERNAL_ERROR" && event.disposition === "uncertain") || false, "snapshot failure classified uncertain", 5000);
  assert.equal(observer.query("SELECT COUNT(*) n FROM action_reports WHERE action_id=?", [mutated.actionID])[0]!.n, 0);
  const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
  const spool = new DatabaseSync(join(spoolDirectory, "report-spool.sqlite"), { readOnly: true });
  const row = spool.prepare("SELECT source,state,report FROM reports").get()!; spool.close();
  const source = JSON.parse(row.source as string); assert.equal(source.actionID, mutated.actionID); assert.equal(source.attemptID, mutated.attemptID);
  assert.equal(row.state, "reserved"); assert.equal(row.report, null);
  const provider = new ExternalEffectStore(providerPath); try { assert.equal(provider.records().effects.length, 1); assert.equal(provider.records().requests.length, 1); } finally { provider.close(); }
  t.diagnostic(JSON.stringify({ runID: run.runID, actionID: mutated.actionID, attemptID: mutated.attemptID, state: row.state, reportCount: 0, providerEffects: 1, result: "unknown" }));
});
