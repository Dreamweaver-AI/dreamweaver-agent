import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

// Same forward-then-destroy technique as harness/test/connection.test.ts.
// Only this test facility drops replies; ordinary caller code knows no RPC internals.
export async function startFaultProxy({ target, host, port, controlToken, directory }) {
  let dropKey = null;
  const server = createServer((incoming, outgoing) => { void (async () => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    if (incoming.url === "/control/drop-submit") {
      if (incoming.headers.authorization !== `Bearer ${controlToken}`) { outgoing.writeHead(403); outgoing.end(); return; }
      dropKey = JSON.parse(body.toString()).requestKey;
      outgoing.setHeader("content-type", "application/json"); outgoing.end(JSON.stringify({ armed: dropKey })); return;
    }
    const response = await fetch(`${target}${incoming.url}`, { method: incoming.method,
      headers: { authorization: incoming.headers.authorization ?? "", "content-type": "application/json" }, body,
      signal: AbortSignal.timeout(15_000) });
    const bytes = Buffer.from(await response.arrayBuffer());
    const request = JSON.parse(body.toString());
    if (dropKey && request.method === "client.submit" && request.params.requestKey === dropKey && response.ok) {
      const returned = JSON.parse(bytes.toString());
      if (returned.ok) {
        appendFileSync(`${directory}/faults.jsonl`, `${JSON.stringify({ event: "submit.response.dropped", requestKey: dropKey, receipt: returned.result })}\n`);
        dropKey = null; outgoing.destroy(); return;
      }
    }
    outgoing.writeHead(response.status, { "content-type": "application/json" }); outgoing.end(bytes);
  })().catch(() => { outgoing.destroy(); }); });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  return { endpoint: `http://${host.includes(":") ? `[${host}]` : host}:${server.address().port}`,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
