import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

// Independent provider ledger. No Harness database, token, API or internal state.
export async function startEffects({ directory, host, port, workerToken, auditToken, controlToken }) {
  const receipts = new Map(), hidden = new Set(), pending = new Map(), requests = [];
  let next = "normal";
  const record = event => appendFileSync(`${directory}/effects.jsonl`, `${JSON.stringify(event)}\n`);
  const reply = (response, value, status = 200) => {
    response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value));
  };
  function commit(body) {
    const existing = receipts.get(body.actionID);
    if (existing) {
      if (["version", "input", "output"].some(key => existing[key] !== body[key])) throw new Error("Provider idempotency conflict");
      return existing;
    }
    const receipt = { id: randomUUID(), ...body };
    record({ event: "effect.committed", receipt }); // Durable before a response is sent.
    receipts.set(body.actionID, receipt);
    return receipt;
  }
  const server = createServer((incoming, outgoing) => { void (async () => {
    const url = new URL(incoming.url, "http://provider");
    const token = incoming.headers.authorization;
    const expected = url.pathname.startsWith("/control") ? controlToken : url.pathname.startsWith("/audit") ? auditToken : workerToken;
    if (token !== `Bearer ${expected}`) return reply(outgoing, { error: "unauthorized" }, 403);
    if (incoming.method === "POST") {
      const chunks = []; let bytes = 0;
      for await (const chunk of incoming) { bytes += chunk.length; if (bytes > 4096) return reply(outgoing, { error: "too large" }, 413); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (url.pathname === "/control") {
        if (!["normal", "drop", "hold"].includes(body.next)) return reply(outgoing, { error: "invalid mode" }, 400);
        next = body.next; return reply(outgoing, { armed: next });
      }
      if (url.pathname === "/control/release") {
        const held = pending.get(body.actionID);
        if (!held) return reply(outgoing, { error: "not held" }, 404);
        pending.delete(body.actionID);
        const r = commit(held.body);
        if (body.dropResponse === true) held.response.destroy(); else reply(held.response, r);
        return reply(outgoing, r);
      }
      if (url.pathname === "/control/reveal") { hidden.delete(body.actionID); return reply(outgoing, { revealed: body.actionID }); }
      if (url.pathname !== "/effects") return reply(outgoing, null, 404);
      if (typeof body.actionID !== "string" || typeof body.input !== "string" || typeof body.output !== "string"
        || !["1", "2"].includes(body.version) || body.output !== body.input.replace(/[a-z]/g, c => c.toUpperCase())) return reply(outgoing, { error: "invalid processing result" }, 400);
      const mode = next; next = "normal";
      const request = { event: "effect.request", ...body, mode };
      requests.push(request); record(request);
      if (mode === "hold") { pending.set(body.actionID, { body, response: outgoing }); return; }
      const r = commit(body);
      if (mode === "drop") { hidden.add(body.actionID); outgoing.destroy(); return; }
      return reply(outgoing, r);
    }
    if (incoming.method !== "GET") return reply(outgoing, null, 405);
    if (url.pathname === "/audit") return reply(outgoing, { requests, receipts: [...receipts.values()], held: [...pending.keys()] });
    if (url.pathname.startsWith("/audit/")) return reply(outgoing, receipts.get(decodeURIComponent(url.pathname.slice(7))) ?? null);
    if (url.pathname.startsWith("/effects/")) {
      const id = decodeURIComponent(url.pathname.slice(9));
      record({ event: "effect.lookup", actionID: id, visible: !hidden.has(id) && receipts.has(id) });
      return reply(outgoing, hidden.has(id) ? null : receipts.get(id) ?? null);
    }
    return reply(outgoing, null, 404);
  })().catch(() => reply(outgoing, { error: "provider request failed" }, 500)); });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  return { endpoint: `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}`,
    async close() {
      for (const held of pending.values()) held.response.destroy();
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    } };
}
