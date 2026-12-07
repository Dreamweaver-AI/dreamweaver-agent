import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ExternalEffectStore, FileResources, startEffectServer, type ResourceRecord } from "./fixtures/external-effects.js";

type WorkerMessage = { phase: string; pid: number; record?: ResourceRecord; message?: string };
function worker(directory: string, mode: string, content: string) {
  const child = fork(fileURLToPath(new URL("./fixtures/resource-worker.ts", import.meta.url)), [directory, mode, content], {
    execArgv: ["--import", "tsx"], windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const messages: WorkerMessage[] = [];
  const pending: { phase: string; resolve(value: WorkerMessage): void; reject(error: Error): void }[] = [];
  let stderr = "";
  child.stderr!.on("data", value => { stderr = `${stderr}${value}`.slice(-4096); });
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", line => {
    const message = JSON.parse(line) as WorkerMessage;
    messages.push(message);
    for (const waiter of pending.filter(waiter => waiter.phase === message.phase)) waiter.resolve(message);
  });
  const closed = once(child, "close");
  child.on("close", () => {
    for (const waiter of pending) if (!messages.some(message => message.phase === waiter.phase)) {
      waiter.reject(new Error(`Resource worker exited before ${waiter.phase}: ${stderr}; ${JSON.stringify(messages)}`));
    }
  });
  return {
    child, closed,
    wait(phase: string): Promise<WorkerMessage> {
      const found = messages.find(message => message.phase === phase);
      return found ? Promise.resolve(found) : new Promise((resolve, reject) => pending.push({ phase, resolve, reject }));
    },
    async kill() { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed; },
  };
}

function rawResource(directory: string): ResourceRecord {
  const hash = createHash("sha256").update("shared/resource").digest("hex");
  return JSON.parse(readFileSync(join(directory, `${hash}.json`), "utf8")) as ResourceRecord;
}
function appliedCount(directory: string): number {
  const database = new DatabaseSync(join(directory, "resource-evidence.sqlite"));
  try { return Number(database.prepare("SELECT COUNT(*) AS n FROM file_operations WHERE state='applied'").get()!.n); }
  finally { database.close(); }
}

for (const boundary of ["after-intent", "after-effect-before-evidence"] as const) {
  test(`file evidence recovers real process kill at ${boundary} without inventing an effect`, { timeout: 15_000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "harness-file-evidence-"));
    const before = new FileResources(directory).write("shared/resource", "before");
    const subprocess = worker(directory, boundary, "intended-after");
    t.after(async () => { await subprocess.kill(); rmSync(directory, { recursive: true, force: true }); });
    await subprocess.wait("ready"); subprocess.child.send("go");
    const stopped = await subprocess.wait(boundary);
    await subprocess.kill();
    const intended = stopped.record!;
    assert.notEqual(stopped.pid, process.pid);
    assert.equal(appliedCount(directory), 1, "crashed transaction cannot have logged an uncommitted result");
    assert.deepEqual(rawResource(directory), boundary === "after-intent" ? before : intended);
    const reopened = new FileResources(directory);
    const expected = boundary === "after-intent" ? [before] : [before, intended];
    assert.deepEqual(reopened.writes(), expected);
    assert.deepEqual(new FileResources(directory).writes(), expected, "repeated recovery must not duplicate evidence");
    assert.deepEqual(reopened.read("shared/resource"), expected.at(-1));
    const next = reopened.write("shared/resource", "next");
    assert.equal(next.version, 3, "a durable unexecuted intent reserves its version but is not an effect");
    assert.equal(new Set(reopened.writes().map(record => record.version)).size, expected.length + 1);
    t.diagnostic(JSON.stringify({ boundary, killedPID: stopped.pid, intendedWriteID: intended.writeID, actualEffectsBeforeNext: expected.length, recoveredVersions: expected.map(record => record.version) }));
  });
}

test("recovered evidence is committed before a second writer can die with a new intent", { timeout: 15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-file-double-crash-"));
  const seed = new FileResources(directory).write("shared/resource", "before");
  const first = worker(directory, "after-effect-before-evidence", "actual-effect");
  let second: ReturnType<typeof worker> | undefined;
  t.after(async () => { await first.kill(); await second?.kill(); rmSync(directory, { recursive: true, force: true }); });
  await first.wait("ready"); first.child.send("go");
  const actual = (await first.wait("after-effect-before-evidence")).record!;
  await first.kill();
  second = worker(directory, "after-intent", "never-applied");
  await second.wait("ready"); second.child.send("go");
  await second.wait("after-intent"); await second.kill();
  assert.deepEqual(rawResource(directory), actual);
  assert.equal(appliedCount(directory), 2, "the first recovery must survive the second transaction rollback");
  assert.deepEqual(new FileResources(directory).writes(), [seed, actual]);
});

test("independent concurrent file writers allocate distinct monotonic versions and complete evidence", { timeout: 15_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), "harness-file-concurrency-"));
  // Create the provider database before releasing both writers. Concurrent WAL
  // initialization is separate from the serialized effect writes under test.
  assert.deepEqual(new FileResources(directory).writes(), []);
  const writers = [worker(directory, "concurrent", "from-writer-a"), worker(directory, "concurrent", "from-writer-b")];
  t.after(async () => { await Promise.all(writers.map(writer => writer.kill())); rmSync(directory, { recursive: true, force: true }); });
  await Promise.all(writers.map(writer => writer.wait("ready")));
  writers.forEach(writer => writer.child.send("go"));
  const messages = await Promise.all(writers.map(writer => writer.wait("done")));
  await Promise.all(writers.map(writer => writer.closed));
  const actual = new FileResources(directory);
  const evidence = actual.writes();
  assert.deepEqual(evidence.map(record => record.version), [1, 2]);
  assert.equal(new Set(evidence.map(record => record.writeID)).size, 2);
  assert.deepEqual(new Set(evidence.map(record => record.writerPID)), new Set(messages.map(message => message.pid)));
  assert.equal(new Set(messages.map(message => message.pid)).size, 2);
  assert.deepEqual(rawResource(directory), evidence[1]);
  assert.deepEqual(actual.read("shared/resource"), evidence[1]);
  assert.deepEqual(new Set(evidence.map(record => record.content)), new Set(["from-writer-a", "from-writer-b"]));
  t.diagnostic(JSON.stringify({ writerPIDs: messages.map(message => message.pid), versions: evidence.map(record => record.version), effectWriteIDs: evidence.map(record => record.writeID) }));
});

test("unknown pre-existing resource cannot be overwritten or assigned a fabricated first version", () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-unknown-file-"));
  try {
    const unknown = { resourceID: "shared/resource", version: 7, content: "unknown existing effect", writerPID: process.pid };
    const hash = createHash("sha256").update("shared/resource").digest("hex");
    const path = join(directory, `${hash}.json`);
    const originalBytes = JSON.stringify(unknown);
    writeFileSync(path, originalBytes);
    const resources = new FileResources(directory);
    assert.throws(() => resources.read("shared/resource"), /RESOURCE_EVIDENCE_CONFLICT/);
    assert.throws(() => resources.write("shared/resource", "must not overwrite"), /RESOURCE_EVIDENCE_CONFLICT/);
    assert.equal(readFileSync(path, "utf8"), originalBytes);
    assert.deepEqual(resources.writes(), []);
    assert.equal(readdirSync(directory).filter(name => name.endsWith(".intent.json")).length, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("HTTP attribution preserves reported attempt claims separately from observed provider process", async () => {
  const directory = mkdtempSync(join(tmpdir(), "harness-provider-attribution-"));
  const store = new ExternalEffectStore(join(directory, "provider.sqlite"));
  const server = await startEffectServer(store);
  try {
    const firstWriter = { attemptID: "attempt-a", epoch: 1, pid: process.pid + 100_000 };
    const secondWriter = { attemptID: "attempt-b", epoch: 2, pid: process.pid + 100_001 };
    const send = (writer?: unknown, key = "stable-action") => fetch(`${server.url}/effects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key, value: { effect: true }, ...(writer === undefined ? {} : { writer }) }),
    });
    const first = await send(firstWriter);
    assert.equal(first.status, 200);
    const receipt = await first.json();
    assert.deepEqual(await (await send(secondWriter)).json(), receipt);
    assert.equal((await send(undefined, "no-writer")).status, 200);
    for (const writer of [null, {}, { ...firstWriter, epoch: -1 }, { ...firstWriter, pid: 0 }, { ...firstWriter, other: true }]) {
      assert.equal((await send(writer)).status, 400);
    }
    const records = await (await fetch(`${server.url}/records`)).json() as ReturnType<ExternalEffectStore["records"]>;
    assert.equal(records.effects.length, 2);
    assert.equal(records.requests.length, 3);
    assert.deepEqual(records.requests.map(request => request.reportedWriter), [firstWriter, secondWriter, null]);
    assert.deepEqual(records.requests.map(request => request.observedProviderPID), [process.pid, process.pid, process.pid]);
    assert.notEqual(records.requests[0]!.reportedWriter!.pid, records.requests[0]!.observedProviderPID);
    assert.deepEqual(records.effects.find(effect => effect.key === "stable-action")!.reportedWriter, firstWriter);
  } finally { await server.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});
