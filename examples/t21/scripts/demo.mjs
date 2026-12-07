import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startEffects } from "../host/effects.mjs";
import { startFaultProxy } from "../host/fault-proxy.mjs";

const example = fileURLToPath(new URL("../", import.meta.url));
const project = resolve(example, "../..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npmCLI = process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
const marker = ".t21-example";
const scenarios = ["normal", "uncertain", "cancel", "versions", "all"];
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HARNESS_") && !key.startsWith("EFFECT_") && !key.startsWith("T21_")));

function command(program, args, { cwd = project, env = baseEnv, log, capture = false } = {}) {
  return new Promise((done, reject) => {
    // Invoke npm's JS entry on Windows so paths with spaces need no shell quoting.
    let executable = program, parameters = args;
    if (process.platform === "win32" && program === npm) {
      if (!existsSync(npmCLI)) return reject(new Error("Cannot locate npm CLI; set npm_execpath to npm-cli.js"));
      executable = process.execPath; parameters = [npmCLI, ...args];
    }
    const child = spawn(executable, parameters, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", data => { if (capture) output += data.toString(); process.stdout.write(data); log?.write(data); });
    child.stderr.on("data", data => { process.stderr.write(data); log?.write(data); });
    child.once("error", reject);
    child.once("close", (code, signal) => code === 0 ? done(output) : reject(new Error(`${program} ${args[0]} exited ${code ?? signal}`)));
  });
}

function checkedDirectory(value) {
  if (!value) throw new Error("Pass the isolated directory printed by prepare");
  const directory = resolve(value);
  if (!existsSync(join(directory, marker))) throw new Error("Directory is not owned by this T21 example");
  const saved = JSON.parse(readFileSync(join(directory, marker), "utf8"));
  if (saved.directory !== directory || saved.project !== project) throw new Error("T21 marker does not match this directory/project");
  return directory;
}

async function prepare(destination) {
  if (destination && existsSync(resolve(destination))) throw new Error("prepare requires a new directory");
  mkdirSync(join(project, ".artifacts"), { recursive: true });
  const directory = destination ? resolve(destination) : mkdtempSync(join(project, ".artifacts", "t21-"));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, marker), JSON.stringify({ directory, project }));
  const log = createWriteStream(join(directory, "build.log"));
  try {
    await command(npm, ["run", "build"], { log });
    const packed = JSON.parse(await command(npm, ["pack", "--json", "--ignore-scripts", "--pack-destination", directory, "--workspaces=false"], { log, capture: true }));
    if (packed.length !== 1 || typeof packed[0].filename !== "string") throw new Error("npm pack did not return one package filename");
    const tarball = join(directory, packed[0].filename);
    for (const role of ["caller", "worker"]) {
      const target = join(directory, role);
      cpSync(join(example, role), target, { recursive: true });
      if (role === "caller") {
        mkdirSync(join(target, "scripts"));
        for (const file of ["acceptance.ts", "caller.test.ts"]) cpSync(join(example, "scripts", file), join(target, "scripts", file));
      }
      await command(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--workspaces=false", tarball], { cwd: target, log });
      await command(npm, ["run", "build"], { cwd: target, log });
    }
    writeFileSync(join(directory, "prepared"), "ready");
    console.log(JSON.stringify({ event: "prepared", directory }));
    return directory;
  } finally { log.end(); }
}

const credentialNames = ["HARNESS_TOKEN", "HARNESS_WORKER_TOKEN", "HARNESS_ADMIN_TOKEN", "HARNESS_OUTSIDER_TOKEN", "EFFECT_WORKER_TOKEN", "EFFECT_AUDIT_TOKEN", "T21_CONTROL_TOKEN"];
function credentials(generate) {
  return Object.fromEntries(credentialNames.map(name => {
    const value = process.env[name] ?? (generate ? randomUUID() : null);
    if (!value) throw new Error(`Manual start/run requires ${name} in the environment`);
    return [name, value];
  }));
}

async function start(directory, secrets) {
  if (!existsSync(join(directory, "prepared"))) throw new Error("Run prepare first");
  if (existsSync(join(directory, "running.json"))) throw new Error("This directory is already running");
  const host = process.env.T21_HOST ?? "127.0.0.1";
  const port = name => {
    const value = Number(process.env[name] ?? 0);
    if (!Number.isSafeInteger(value) || value < 0 || value > 65535) throw new Error(`Invalid ${name}`);
    return value;
  };
  let service, effects, proxy, worker;
  const workerLog = createWriteStream(join(directory, "worker.log"), { flags: "a" });
  const exited = () => worker?.exitCode !== null || worker?.signalCode !== null;
  async function close() {
    if (worker && !exited()) {
      if (worker.connected) worker.send("stop");
      const stopped = once(worker, "exit");
      await Promise.race([stopped, delay(8000, undefined, { ref: false })]);
      if (!exited()) { worker.kill(); await stopped; } // Only this owned child.
    }
    workerLog.end();
    await proxy?.close(); await service?.close(); await effects?.close();
    rmSync(join(directory, "running.json"), { force: true });
    rmSync(join(directory, "stop-request"), { force: true });
    console.log(JSON.stringify({ event: "stopped", directory }));
  }
  try {
    const { coordinator } = await import("../host/coordinator.mjs");
    effects = await startEffects({ directory, host, port: port("T21_EFFECT_PORT"), workerToken: secrets.EFFECT_WORKER_TOKEN,
      auditToken: secrets.EFFECT_AUDIT_TOKEN, controlToken: secrets.T21_CONTROL_TOKEN });
    service = await coordinator(join(directory, "coordinator.sqlite"), {
      caller: secrets.HARNESS_TOKEN, worker: secrets.HARNESS_WORKER_TOKEN, admin: secrets.HARNESS_ADMIN_TOKEN, outsider: secrets.HARNESS_OUTSIDER_TOKEN,
    }, host, port("T21_COORDINATOR_PORT"));
    proxy = await startFaultProxy({ target: service.endpoint, directory, host, port: port("T21_PROXY_PORT"), controlToken: secrets.T21_CONTROL_TOKEN });
    const readyFile = join(directory, "worker-ready"); rmSync(readyFile, { force: true });
    worker = spawn(process.execPath, ["dist/main.js"], { cwd: join(directory, "worker"), windowsHide: true,
      env: { ...baseEnv, HARNESS_ENDPOINT: service.endpoint, HARNESS_WORKER_TOKEN: secrets.HARNESS_WORKER_TOKEN,
        EFFECT_ENDPOINT: effects.endpoint, EFFECT_WORKER_TOKEN: secrets.EFFECT_WORKER_TOKEN, T21_READY_FILE: readyFile },
      stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let workerFailure;
    worker.once("error", error => { workerFailure = error; });
    worker.stdout.pipe(workerLog, { end: false }); worker.stderr.pipe(workerLog, { end: false });
    const deadline = Date.now() + 15_000;
    while (!existsSync(readyFile)) {
      if (workerFailure || exited() || Date.now() > deadline) throw new Error("Worker failed to start; inspect worker.log", { cause: workerFailure });
      await delay(100);
    }
    const runtime = { directory, hostPID: process.pid, workerPID: worker.pid, endpoint: proxy.endpoint, coordinator: service.endpoint, effects: effects.endpoint };
    writeFileSync(join(directory, "running.json"), JSON.stringify(runtime, null, 2));
    writeFileSync(join(directory, "processes.json"), JSON.stringify({ ...runtime, startedAt: new Date().toISOString() }, null, 2));
    console.log(JSON.stringify({ event: "started", ...runtime }));
    return { runtime, close, isRunning: () => !exited() };
  } catch (error) { await close(); throw error; }
}

async function run(directory, scenario, secrets) {
  if (!scenarios.includes(scenario)) throw new Error(`Expected one of: ${scenarios.join(", ")}`);
  const runtime = JSON.parse(readFileSync(join(directory, "running.json"), "utf8"));
  const log = createWriteStream(join(directory, `${scenario}.log`), { flags: "a" });
  try {
    await command(process.execPath, ["dist/scripts/acceptance.js", scenario], { cwd: join(directory, "caller"), log,
      env: { ...baseEnv, HARNESS_ENDPOINT: runtime.endpoint, EFFECT_ENDPOINT: runtime.effects,
        HARNESS_TOKEN: secrets.HARNESS_TOKEN, HARNESS_ADMIN_TOKEN: secrets.HARNESS_ADMIN_TOKEN,
        HARNESS_OUTSIDER_TOKEN: secrets.HARNESS_OUTSIDER_TOKEN, EFFECT_AUDIT_TOKEN: secrets.EFFECT_AUDIT_TOKEN,
        T21_CONTROL_TOKEN: secrets.T21_CONTROL_TOKEN, T21_JOURNAL: join(directory, "journal"), T21_OUTPUT: directory } });
  } finally { log.end(); }
}

const [operation = "all", argument, scenario = "normal"] = process.argv.slice(2);
try {
  if (operation === "prepare") await prepare(argument);
  else if (operation === "stop") {
    const directory = checkedDirectory(argument);
    if (!existsSync(join(directory, "running.json"))) throw new Error("This example directory is not running");
    writeFileSync(join(directory, "stop-request"), "stop");
  } else if (operation === "clean") {
    const directory = checkedDirectory(argument);
    if (existsSync(join(directory, "running.json"))) throw new Error("Stop this example first");
    // Verify resolved recursive-delete target is a child of this project's .artifacts.
    const inside = relative(realpathSync(join(project, ".artifacts")), realpathSync(directory));
    if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error("clean only accepts an owned child of package/.artifacts");
    rmSync(directory, { recursive: true });
  } else if (operation === "run") await run(checkedDirectory(argument), scenario, credentials(false));
  else if (operation === "start") {
    const directory = checkedDirectory(argument), running = await start(directory, credentials(false));
    let stopped = false;
    const stop = () => { stopped = true; };
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    try {
      while (!stopped && !existsSync(join(directory, "stop-request"))) {
        if (!running.isRunning()) throw new Error("Worker exited; inspect worker.log");
        await delay(250);
      }
    } finally { await running.close(); }
  } else if (scenarios.includes(operation)) {
    const directory = await prepare(argument), secrets = credentials(true), running = await start(directory, secrets);
    try { await run(directory, operation, secrets); }
    finally { await running.close(); }
  } else throw new Error("Usage: demo.mjs [all|normal|uncertain|cancel|versions|prepare|start|run|stop|clean] [directory] [scenario]");
} catch (error) { console.error(error); process.exitCode = 1; }
