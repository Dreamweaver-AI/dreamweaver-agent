import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { SQLiteStore } from "../../src/persistence/index.js";

const defaultDirectory = `.artifacts/t22-${randomUUID()}`;
export function processFixture(t: TestContext, name: string) {
  const directory = resolve(process.env.HARNESS_T22_DIR ?? defaultDirectory, name);
  assert(!existsSync(join(directory, "control.jsonl")), "Use a new T22 directory; existing evidence is never overwritten");
  mkdirSync(directory, { recursive: true });
  const journal = (event: object) => appendFileSync(join(directory, "control.jsonl"), JSON.stringify({ at: Date.now(), controllerPID: process.pid, ...event }) + "\n");
  const children: { kill(reason?: string): Promise<void> }[] = [];
  function start(config: object, fixture = "t22-process.ts", args?: string[]) {
    const child = fork(fileURLToPath(new URL(fixture, import.meta.url)), args ?? [JSON.stringify({ ...config, directory })],
      { execArgv: ["--import", "tsx"], windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: { ...process.env, TMP: directory, TEMP: directory, TMPDIR: directory } });
    const closed = once(child, "close"), messages: any[] = [];
    const waiters = new Set<{ phase: string; matches(value: any): boolean; resolve(value: any): void; reject(error: Error): void }>();
    child.stdout!.on("data", data => appendFileSync(join(directory, `${child.pid}.stdout.txt`), data));
    child.stderr!.on("data", data => appendFileSync(join(directory, `${child.pid}.stderr.txt`), data));
    child.on("message", (message: any) => { messages.push(message); journal({ event: "signal", ...message }); for (const waiter of waiters) if (waiter.phase === message.phase && waiter.matches(message)) { waiters.delete(waiter); waiter.resolve(message); } });
    child.on("exit", (code, signal) => { journal({ event: "exit", pid: child.pid, code, signal }); for (const waiter of waiters) waiter.reject(new Error(`${child.pid} exited before ${waiter.phase}: ${code}/${signal}`)); });
    const result = { child, messages,
      wait(phase: string, matches: (value: any) => boolean = () => true): Promise<any> {
        const existing = messages.find(message => message.phase === phase && matches(message));
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => { const waiter = { phase, matches, resolve: (value: any) => { clearTimeout(timer); resolve(value); }, reject: (error: Error) => { clearTimeout(timer); reject(error); } }; const timer = setTimeout(() => { waiters.delete(waiter); reject(new Error(`Timeout ${child.pid}: ${phase}`)); }, 15_000); waiters.add(waiter); });
      },
      async kill(reason = "cleanup") {
        if (child.exitCode !== null || child.signalCode !== null) return;
        journal({ event: "force-kill", pid: child.pid, reason, command: `process.kill(${child.pid}, 'SIGKILL')`, platform: process.platform });
        assert(child.kill("SIGKILL"));
        const exit = await closed;
        assert(child.exitCode !== null || child.signalCode !== null);
        assert.throws(() => process.kill(child.pid!, 0), /ESRCH/);
        journal({ event: "confirmed-dead", pid: child.pid, exit });
      },
    };
    children.push(result); journal({ event: "start", pid: child.pid, fixture, role: (config as any).role, nodeID: (config as any).nodeID });
    return result;
  }
  let observer: SQLiteStore | undefined;
  t.after(async () => { for (const child of children.reverse()) await child.kill(); observer?.close(); });
  return { directory, start, journal,
    db() { return observer ??= new SQLiteStore(join(directory, "coordinator.sqlite"), { readOnly: true }); },
    save(name: string, value: unknown) { writeFileSync(join(directory, `${name}.json`), JSON.stringify(value, null, 2)); },
    snapshot() {
      const db = observer ??= new SQLiteStore(join(directory, "coordinator.sqlite"), { readOnly: true });
      return Object.fromEntries(["domain", "commands", "runs", "actions", "frames", "facts", "frame_facts", "waits", "business_attempts", "business_leases", "action_attempt_state", "action_reports", "action_observations", "work_items", "prepare_rounds", "validation_jobs", "remote_run_links", "history"].map(table => [table, db.query(`SELECT * FROM ${table}`)]));
    },
  };
}
