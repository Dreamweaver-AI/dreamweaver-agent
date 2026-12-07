import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { connectHarness, HarnessError } from "@dreamweaver_ai/agent/harness";
import * as runtime from "@dreamweaver_ai/agent/runtime";
import { modelFixture } from "../../examples/agent/fixture.js";

test("public runtime starts with authentication, closes idempotently and reopens the same domain", async t => {
  assert.deepEqual(Object.keys(runtime).sort(), ["StaticAuthentication", "startCoordinator"]);
  const directory = mkdtempSync(join(tmpdir(), "harness-public-runtime-"));
  const authentication = new runtime.StaticAuthentication([{ token: "caller", grant: { principalID: "alice", roles: ["client"], operations: [], definitions: [] } }]);
  const databasePath = join(directory, "db.sqlite");
  const sessions: Awaited<ReturnType<typeof connectHarness>>[] = [];
  let coordinator: runtime.Coordinator | undefined;
  t.after(async () => {
    try { for (const session of sessions) await session.close(); }
    finally { try { await coordinator?.close(); } finally { rmSync(directory, { recursive: true, force: true }); } }
  });
  coordinator = await runtime.startCoordinator({ databasePath, authentication });
  await assert.rejects(connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "invalid" }),
    error => error instanceof HarnessError && error.info.code === "UNAUTHENTICATED");
  const session = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "caller" }); sessions.push(session);
  assert.equal(session.binding.principalID, "alice");
  assert.equal(coordinator.inspectRecovery().scope, "none");
  const endpoint = coordinator.endpoint, domainID = session.binding.domainID;
  await session.close();
  await Promise.all([coordinator.close(), coordinator.close()]);
  coordinator = await runtime.startCoordinator({ databasePath, authentication, port: Number(new URL(endpoint).port) });
  const reopened = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => "caller" }); sessions.push(reopened);
  assert.equal(reopened.binding.domainID, domainID);
  assert.equal(coordinator.endpoint, endpoint);
});

test("offline example and three-file template run from an installed package without source files", { timeout: 45_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-installed-runtime-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const installed = join(directory, "node_modules", "@dreamweaver_ai", "agent");
  mkdirSync(installed, { recursive: true });
  cpSync(join(root, "package.json"), join(installed, "package.json"));
  for (const path of manifest.files as string[]) {
    const target = join(installed, path); mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, path), target, { recursive: true });
  }
  // Reuse installed third-party dependencies; application code comes only from
  // the published file list, in a separate directory and plain Node process.
  for (const dependency of Object.keys(manifest.dependencies)) {
    const target = join(directory, "node_modules", dependency); mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(root, "node_modules", dependency), target, process.platform === "win32" ? "junction" : "dir");
  }
  writeFileSync(join(directory, "package.json"), JSON.stringify({ private: true, type: "module" }));
  const example = join(installed, "examples", "agent", "minimal.mjs"), data = join(directory, "data");
  const run = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [example, data], { cwd: directory, windowsHide: true, timeout: 20_000 });
    return JSON.parse(stdout);
  };
  const first = await run();
  assert.equal(first.kind, "completed");
  assert.equal(typeof first.run.id, "string");
  assert.deepEqual(first.outcome, { kind: "succeeded", value: "Hello from DreamWeaver" });
  assert.deepEqual(await run(), first);

  const fixture = await modelFixture();
  t.after(() => fixture.close());
  const appDirectory = join(directory, "app");
  cpSync(join(installed, "templates", "agent-app"), appDirectory, { recursive: true });
  const { stdout } = await promisify(execFile)(process.execPath, ["main.mjs", "hello"], {
    cwd: appDirectory, windowsHide: true, timeout: 20_000,
    env: { ...process.env, MODEL_API_KEY: "fixture-only", MODEL_NAME: "fixture-model", MODEL_ACCOUNT_ID: "fixture",
      MODEL_BASE_URL: fixture.url, MODEL_ALLOW_INSECURE_HTTP: "1", AGENT_REQUEST_KEY: "template-1" },
  });
  const result = JSON.parse(stdout);
  assert.equal(result.kind, "completed");
  assert.equal(result.outcome.kind, "succeeded");
  assert.equal(result.outcome.value.text, "hello");
  assert.equal(fixture.requests.length, 1);
});
