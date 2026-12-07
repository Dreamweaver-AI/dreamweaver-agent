import { createServer } from "node:http";
import { once } from "node:events";

/** Deterministic protocol fixture, explicitly NOT a real model. */
export async function modelFixture() {
  const requests: { protocol: string; body: any }[] = [];
  let release: (() => void) | undefined, held = false;
  const server = createServer((req, res) => { void (async () => {
    const chunks = []; for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString()), anthropic = req.url?.includes("messages");
    const previous = requests.filter(r => JSON.stringify(r.body).includes("unknown-fixture")).length;
    requests.push({ protocol: anthropic ? "anthropic-messages" : "openai-responses", body });
    if ((JSON.stringify(body).includes("unknown-fixture") && previous === 0) || (JSON.stringify(body).includes("unknown-after-tool") && JSON.stringify(body).includes("function_call_output") && requests.filter(r => JSON.stringify(r.body).includes("unknown-after-tool")).length === 2)) { res.destroy(); return; }
    if (JSON.stringify(body).includes("hold-fixture") && !held) { held = true; await new Promise<void>(resolve => { release = resolve; }); }
    if (JSON.stringify(body).includes("reject-fixture")) { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "Fixture rejection", type: "authentication_error" } })); return; }
    const hasResult = JSON.stringify(body).includes(anthropic ? '"tool_result"' : '"function_call_output"');
    const callTool = body.tools?.length > 0 && !hasResult;
    const usage = { input_tokens: 3, output_tokens: 2, total_tokens: 5, input_tokens_details: { cached_tokens: 0 }, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const data = anthropic ? { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, stop_reason: JSON.stringify(body).includes("context-limit-fixture") ? "model_context_window_exceeded" : callTool ? "tool_use" : "end_turn", stop_sequence: null, usage,
      content: callTool ? [{ type: "thinking", thinking: "fixture protocol data", signature: "fixture-signature" }, { type: "tool_use", id: "call_echo", name: body.tools[0].name, input: { text: "hello" } }] : [{ type: "text", text: "hello" }] }
      : { id: `resp_${requests.length}`, object: "response", status: "completed", usage,
        output: callTool ? [{ id: "reasoning_fixture", type: "reasoning", summary: [], encrypted_content: "fixture-encrypted" }, { type: "function_call", call_id: "call_echo", name: body.tools[0].name, arguments: '{"text":"hello"}', status: "completed" }]
          : [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "hello", annotations: [] }] }] };
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data));
  })().catch(() => res.destroy()); });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); const address = server.address(); if (!address || typeof address === "string") throw new Error("No fixture address");
  return { url: `http://127.0.0.1:${address.port}`, requests, get held() { return held; }, release: () => release?.(), async close() { release?.(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
