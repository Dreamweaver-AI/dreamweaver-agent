// Transparent, bounded HTTP fault injection. Bytes and authorization are forwarded
// unchanged. A fault never invents a reply or changes a logical request identity.
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { createHash } from "node:crypto";

export async function startProxy(target, record = () => {}) {
  const upstream = new URL(target);
  assert(upstream.protocol === "http:" && upstream.hostname === "127.0.0.1", "Use a loopback service or SSH forward");
  let rule = null, sequence = 0, closed = false;
  const held = new Map(), active = new Set(), upstreamRequests = new Set();
  const log = (event, data = {}) => record({ sequence: ++sequence, at: Date.now(), event, ...data });
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const decode = bytes => { try { return JSON.parse(bytes); } catch { return null; } };
  function pause(stage, correlation, delayMs, outgoing) {
    const id = ++sequence;
    return new Promise(resolve => {
      const finish = released => {
        clearTimeout(timer); held.delete(id); outgoing.off("close", cancelled); resolve(released);
      };
      const cancelled = () => finish(false);
      const timer = setTimeout(() => { finish(false); outgoing.destroy(); log(`${stage}.deadline`, correlation); }, delayMs);
      outgoing.once("close", cancelled);
      held.set(id, { stage, release() { finish(true); }, cancel() { finish(false); outgoing.destroy(); } });
    });
  }
  const matches = (value, correlation, response) => {
    if (!value || (value.method !== "*" && value.method !== correlation.method) || (value.path && value.path !== correlation.path)) return false;
    if (!value.assignment) return true;
    const assignment = response?.result?.assignment;
    if (!assignment) return false;
    const kind = assignment.payload ? "validation" : assignment.action ? "action" : "run";
    return kind === value.assignment && (!value.targetID || value.targetID === (assignment.payload?.ref.id ?? assignment.agent?.id ?? assignment.input?.run.agent.id))
      && (!value.phase || value.phase === assignment.payload?.phase);
  };
  function forward(incoming, body) {
    return new Promise((resolve, reject) => {
      if (closed) { reject(new Error("Proxy closed")); return; }
      const request = httpRequest(new URL(incoming.url, upstream), { method: incoming.method,
        headers: { ...incoming.headers, host: upstream.host }, timeout: 10000 }, response => {
        const chunks = []; let size = 0;
        response.on("data", chunk => { size += chunk.length; if (size > 2 * 1024 * 1024) response.destroy(new Error("Fixture response budget exceeded")); else chunks.push(chunk); });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
      });
      upstreamRequests.add(request);
      request.once("close", () => upstreamRequests.delete(request));
      request.on("timeout", () => request.destroy(new Error("Upstream deadline")));
      request.on("error", reject); request.end(body);
    });
  }
  const server = createServer((incoming, outgoing) => { void (async () => {
    const chunks = []; let size = 0;
    for await (const chunk of incoming) {
      size += chunk.length; if (size > 2 * 1024 * 1024) throw new Error("Fixture request budget exceeded"); chunks.push(chunk);
    }
    const body = Buffer.concat(chunks), value = decode(body);
    const correlation = { path: incoming.url, method: value?.method ?? incoming.method,
      requestID: value?.requestID, requestKey: value?.params?.requestKey,
      nodeID: value?.params?.nodeID, actionID: value?.params?.actionID,
      attemptID: value?.params?.attemptID, grant: value?.params?.grant,
      incarnation: value?.params?.incarnation, assignmentID: value?.params?.assignmentID ?? value?.params?.assignment?.assignmentID,
      jobID: value?.params?.assignment?.jobID, roundID: value?.params?.assignment?.roundID, phase: value?.params?.phase,
      requestSHA256: digest(body) };
    let fault = matches(rule, correlation) ? { ...rule } : null;
    if (fault && --rule.hits === 0) rule = null;
    if (fault?.mode === "interrupt") { log("request.interrupted", correlation); outgoing.destroy(); return; }
    if (fault?.mode === "hold-request") {
      log("request.held", correlation);
      if (!await pause("request", correlation, fault.delayMs, outgoing) || closed || outgoing.destroyed) return;
      fault = null;
    }
    const response = await forward(incoming, body);
    const returned = decode(response.bytes);
    // Response selectors only inspect the real upstream assignment. They never
    // replace it with an empty/successful claim or change the request bytes.
    if (!fault && matches(rule, correlation, returned)) { fault = { ...rule }; if (--rule.hits === 0) rule = null; }
    const receipt = { ...correlation, status: response.status, responseSHA256: digest(response.bytes), returned };
    if (["duplicate", "duplicate-drop-response"].includes(fault?.mode)) {
      const repeated = await forward(incoming, body);
      log("request.duplicated", { ...receipt, repeatedSHA256: digest(repeated.bytes), repeated: decode(repeated.bytes) });
    }
    if (["drop-response", "duplicate-drop-response"].includes(fault?.mode)) { log("response.dropped", receipt); outgoing.destroy(); return; }
    if (fault?.mode === "hold-response") {
      log("response.held", receipt);
      if (!await pause("response", correlation, fault.delayMs, outgoing) || closed || outgoing.destroyed) return;
    }
    if (["report", "reportAction", "client.submit", "verifyLease", "renewLease"].includes(correlation.method)) log("response.forwarded", receipt);
    outgoing.writeHead(response.status, response.headers); outgoing.end(response.bytes);
  })().catch(error => { log("proxy.error", { message: error.message }); outgoing.destroy(); }); });
  server.on("connection", socket => { active.add(socket); socket.on("close", () => active.delete(socket)); });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { endpoint: `http://127.0.0.1:${server.address().port}`,
    arm(value) {
      assert(!closed, "Proxy closed");
      assert(value && ["interrupt", "drop-response", "duplicate", "duplicate-drop-response", "hold-request", "hold-response"].includes(value.mode), "Invalid fault mode");
      assert(Number.isSafeInteger(value.hits) && value.hits >= 1 && value.hits <= 10000, "hits must be 1..10000");
      assert(typeof value.method === "string" && value.method.length > 0, "method required");
      assert(Object.keys(value).every(key => ["mode", "hits", "method", "path", "delayMs", "assignment", "targetID", "phase"].includes(key)), "Unknown fault field");
      if (value.path !== undefined) assert(typeof value.path === "string" && value.path.startsWith("/"), "Invalid path");
      if (value.mode.startsWith("hold-")) assert(Number.isSafeInteger(value.delayMs) && value.delayMs >= 1 && value.delayMs <= 18000, "delayMs must be 1..18000");
      if (value.assignment) assert(["validation", "run", "action"].includes(value.assignment) && value.mode !== "interrupt", "Invalid assignment selector");
      assert(rule === null, "Restore previous fault first"); rule = { ...value }; log("fault.armed", value); return { armed: true };
    },
    release(stage) { for (const item of held.values()) if (!stage || item.stage === stage) item.release(); log("gate.released", { stage }); return { released: true }; },
    restore() { rule = null; this.release(); log("fault.restored"); return { restored: true }; },
    sever() { const connections = active.size; for (const socket of active) socket.destroy(); log("connections.interrupted", { connections }); return { connections }; },
    async close() {
      if (closed) return;
      closed = true; rule = null;
      // Teardown must not release held mutations into the upstream service.
      for (const item of held.values()) item.cancel();
      for (const request of upstreamRequests) request.destroy();
      for (const socket of active) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      log("proxy.closed");
    },
  };
}
