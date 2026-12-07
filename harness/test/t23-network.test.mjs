import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { test } from "node:test";
import { startProxy } from "./fixtures/t23/network-proxy.mjs";

test("T23 entry refuses empty/unknown groups, invalid endpoints and evidence overwrite", () => {
  const directory = resolve(".artifacts", `t23-entry-${randomUUID()}`);
  const run = args => spawnSync(process.platform === "win32" ? "python" : "python3",
    ["harness/scripts/verify-t23.py", ...args, "--output", directory],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  for (const args of [[], ["--group", "netwrok"], ["--group", "smoke", "--ssh-port", "0"], ["--group", "smoke", "--unknown"],
    ["--group", "smoke", "--scenario", "all"], ["--group", "dual", "--scenario", "unknown"],
    ["--group", "collect"], ["--group", "types", "--from-run", "unused"]]) {
    const result = run(args);
    assert.equal(result.error, undefined); assert.notEqual(result.status, 0);
    assert.equal(existsSync(directory), false);
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "original.json"), "old evidence");
  const result = run(["--group", "smoke"]);
  assert.equal(result.error, undefined); assert.notEqual(result.status, 0);
  assert.deepEqual(readdirSync(directory), ["original.json"]);
  assert.equal(readFileSync(join(directory, "original.json"), "utf8"), "old evidence");
});

test("T23 TCP proxy preserves bytes/auth and implements directional loss, hold, duplicate and disconnect", { timeout: 10000 }, async () => {
  const directory = resolve(".artifacts", `t23-proxy-${randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const token = randomUUID(), bytes = '{"method":"mutate","params":{"requestKey":"original"}}';
  const received = [], records = [];
  let held;
  const reached = new Promise(resolve => { held = resolve; });
  const server = createServer((request, response) => { void (async () => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (request.url === "/health") { response.end("reachable"); return; }
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(body, bytes);
    received.push(body);
    response.setHeader("harness-node-capability", "preserved");
    response.end(JSON.stringify({ ok: true, result: { committed: received.length } }));
  })().catch(error => response.destroy(error)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const proxy = await startProxy(`http://127.0.0.1:${server.address().port}`, record => {
    records.push(record); if (record.event === "response.held") held();
  });
  const send = () => fetch(proxy.endpoint + "/v1/rpc", { method: "POST", body: bytes,
    headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
  try {
    assert.throws(() => proxy.arm({ mode: "duplicate", method: "mutate", hits: 0 }));
    proxy.arm({ mode: "duplicate", method: "mutate", hits: 1 });
    const duplicate = await send();
    assert.equal(duplicate.headers.get("harness-node-capability"), "preserved");
    assert.equal(received.length, 2); assert.equal(received[0], received[1]);
    proxy.arm({ mode: "drop-response", method: "mutate", hits: 1 });
    await assert.rejects(send());
    assert.equal(received.length, 3);
    assert.equal(records.find(record => record.event === "response.dropped").returned.result.committed, 3);
    proxy.arm({ mode: "interrupt", method: "mutate", hits: 1 });
    await assert.rejects(send()); assert.equal(received.length, 3);
    proxy.arm({ mode: "hold-response", method: "mutate", path: "/v1/rpc", hits: 1, delayMs: 2000 });
    let delivered = false;
    const pending = send().then(value => { delivered = true; return value; });
    await reached;
    assert.equal(received.length, 4); assert.equal(delivered, false);
    assert.equal(await (await fetch(proxy.endpoint + "/health", { signal: AbortSignal.timeout(1000) })).text(), "reachable");
    proxy.restore();
    assert.deepEqual(await (await pending).json(), { ok: true, result: { committed: 4 } });
    assert(!JSON.stringify(records).includes(token));
  } finally {
    await proxy.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    writeFileSync(join(directory, "proxy-evidence.json"), JSON.stringify({ records, receivedCount: received.length }, null, 2));
  }
});

test("T23 expired and closed request gates never dispatch held mutations", { timeout: 10000 }, async () => {
  const received = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => { received.push(request.url); response.end("ok"); });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const mode of ["deadline", "close"]) {
      let held;
      const reached = new Promise(resolve => { held = resolve; });
      const proxy = await startProxy(`http://127.0.0.1:${server.address().port}`, value => {
        if (value.event === "request.held") held();
      });
      try {
        proxy.arm({ mode: "hold-request", method: "POST", hits: 1, delayMs: mode === "deadline" ? 30 : 2000 });
        const rejected = assert.rejects(fetch(proxy.endpoint + "/must-not-execute", {
          method: "POST", body: "effect", signal: AbortSignal.timeout(3000),
        }));
        await reached;
        if (mode === "close") await proxy.close();
        await rejected;
      } finally { await proxy.close(); }
      // The gate and its upstream requests have finished before this barrier.
      await (await fetch(`http://127.0.0.1:${server.address().port}/barrier`, { signal: AbortSignal.timeout(1000) })).text();
      assert.deepEqual(received, Array(received.length).fill("/barrier"));
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
