// Bounded T22 acceptance. Run from package/. Never commits, cleans old evidence,
// changes production configuration, or executes the whole Harness suite.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const output = resolve(process.argv[2] ?? `.artifacts/t22-${Date.now()}`);
const selected = process.argv[3] ?? "all";
assert(["all", "types", "process", "negative", "support", "core"].includes(selected), `Unknown T22 group: ${selected}`);
// Reserve a fresh evidence directory atomically. Never truncate a previous run.
mkdirSync(dirname(output), { recursive: true });
mkdirSync(output);
const temporary = join(output, "tmp"); mkdirSync(temporary, { recursive: true });
const env = { ...process.env, TMP: temporary, TEMP: temporary, TMPDIR: temporary, HARNESS_T22_DIR: output, HARNESS_T16_EVIDENCE_DIR: join(output, "partial-resources") };
const jobs = [
  { name: "types", commands: [["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], ["-e", "require('node:fs').copyFileSync('core/package.json','dist/core/package.json')"], ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], ["node_modules/typescript/bin/tsc", "-p", "harness/test/consumer/tsconfig.json"]] },
  { name: "process", commands: [["--import", "tsx", "--test", "--test-concurrency=1", "harness/test/t22-process-boundaries.test.ts", "harness/test/t22-runner.test.ts"]] },
  { name: "negative", commands: [["--import", "tsx", "--test", "--test-concurrency=1", "--test-name-pattern=negative control|removing it breaks", "harness/test/t07-lease.test.ts", "harness/test/t12-cancellation-guard.test.ts", "harness/test/t10-execute-dedupe-negative.test.ts"]] },
  { name: "support", commands: [["--import", "tsx", "--test", "--test-concurrency=1", "--test-name-pattern=stale transaction guard|revoked incarnation cannot|disconnect fences|confirmed renewal extends|reconnection needs|later disconnect|rejected revalidation|success report preserves|cancel-before-dispatch|cancellation wins over a Driver|authorized recheck after cancellation|retryable then settled|temporary network partition|independent files evidence|independent absent-query evidence|AbortError after an external effect|missing checkpoint receipt.*cancel", "harness/test/t07-lease.test.ts", "harness/test/t07-lease-clock.test.ts", "harness/test/t10-reports-http.test.ts", "harness/test/t12-cancel-http.test.ts", "harness/test/t15-recheck.test.ts", "harness/test/t15-effect-resolution.test.ts", "harness/test/t19-network-reconnect.test.ts", "harness/test/t16-effect-process.test.ts", "harness/test/t16-engine-competition.test.ts", "harness/test/t16-noncore-effects.test.ts"]] },
  { name: "core", commands: [["--import", "tsx", "--test", ...["core/test", "core/test/realSimulation"].flatMap(dir => readdirSync(dir).filter(file => file.endsWith(".test.ts")).map(file => `${dir}/${file}`))]] },
];
const schema = new DatabaseSync(":memory:");
const environment = { time: new Date().toISOString(), timezone: "Asia/Shanghai", platform: process.platform, arch: process.arch, node: process.version,
  sqlite: schema.prepare("SELECT sqlite_version() version").get().version, typescript: JSON.parse(readFileSync("node_modules/typescript/package.json")).version,
  versions: process.versions, controllerPID: process.pid };
schema.close(); writeFileSync(join(output, "environment.json"), JSON.stringify(environment, null, 2));
const sourceFiles = ["doc/v1/SPEC.md", "doc/v1/CONTRACT.md", "doc/v1/DESIGN.md", "harness/src/bootstrap.ts", "harness/src/message/server.ts", "harness/scripts/verify-t22.mjs", "harness/test/t22-runner.test.ts", "harness/test/t22-process-boundaries.test.ts", "harness/test/fixtures/t22-process.ts", "harness/test/fixtures/t22-control.ts"];
writeFileSync(join(output, "source-hashes.json"), JSON.stringify(Object.fromEntries(sourceFiles.map(file => [file, createHash("sha256").update(readFileSync(file)).digest("hex")])), null, 2));
for (const job of jobs.filter(job => selected === "all" || selected === job.name)) {
  const path = join(output, `${job.name}.txt`); writeFileSync(path, "");
  for (const args of job.commands) {
    const command = { executable: process.execPath, args, cwd: process.cwd(), started: new Date().toISOString() };
    appendFileSync(path, JSON.stringify(command) + "\n");
    const child = spawn(process.execPath, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", data => appendFileSync(path, data)); child.stderr.on("data", data => appendFileSync(path, data));
    const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    appendFileSync(path, `\n${JSON.stringify({ exit: code, ended: new Date().toISOString() })}\n`);
    if (code !== 0) { process.stdout.write(readFileSync(path)); process.exitCode = 1; break; }
  }
  assert(!process.exitCode, `${job.name} failed; retained ${path}`);
  process.stdout.write(`${job.name}: passed; ${path}\n`);
}
process.stdout.write(`T22 artifacts: ${output}\n`);
