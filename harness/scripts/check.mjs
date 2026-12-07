import { spawn } from "node:child_process";

const steps = [
  ["typecheck", 5 * 60_000],
  ["test", 45 * 60_000],
  ["test:core", 15 * 60_000],
  ["test:agent", 15 * 60_000],
];

function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "inherit" });
  else try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
}

function run(step, timeoutMs) {
  return new Promise(resolve => {
    let settled = false;
    const finish = (code) => { if (settled) return; settled = true; clearTimeout(timer); resolve(code); };
    const child = spawn("npm", ["run", step], { shell: true, stdio: "inherit" });
    const timer = setTimeout(() => {
      console.error(`\n${step} exceeded ${timeoutMs}ms; killing its process tree`);
      killTree(child.pid);
      finish(1);
    }, timeoutMs);
    child.on("exit", (code, signal) => finish(code ?? (signal ? 1 : 0)));
    child.on("error", () => finish(1));
  });
}

const failed = [];
for (const [step, timeoutMs] of steps) {
  console.log(`\n== npm run ${step} ==`);
  const status = await run(step, timeoutMs);
  if (status !== 0) failed.push(`${step} exited ${status}`);
}
if (failed.length) {
  console.error(`\ncheck failed:\n${failed.map(item => `- ${item}`).join("\n")}`);
  process.exit(1);
}
