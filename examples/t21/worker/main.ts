import { writeFileSync } from "node:fs";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { textAgent } from "./agent.js";
import { effectBinding, textCapacity, textPolicy } from "./capacity.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const session = await connectHarness({ endpoint: required("HARNESS_ENDPOINT"), tokenProvider: () => required("HARNESS_WORKER_TOKEN") });
try {
  const node = session.createNode({
    nodeID: "t21-worker", concurrency: { runs: 2, actions: 2 },
    policies: [{ ref: textPolicy.ref, config: {} }],
    onProgress: event => console.log(JSON.stringify({ event: "progress", ...event })),
    onMetric: event => console.log(JSON.stringify({ event: "metric", ...event })),
    onError: error => console.error(JSON.stringify({ event: "node.error", code: error.code, disposition: error.disposition })),
  });
  const binding = effectBinding(required("EFFECT_ENDPOINT"), required("EFFECT_WORKER_TOKEN"));
  node.registerAgent(textAgent);
  node.registerPolicy(textPolicy);
  node.registerCapacity(textCapacity("1"), binding);
  node.registerCapacity(textCapacity("2"), binding);
  await node.start();
  if (process.env.T21_READY_FILE) writeFileSync(process.env.T21_READY_FILE, "ready");
  console.log(JSON.stringify({ event: "node.ready", nodeID: "t21-worker" }));
  await new Promise<void>(resolve => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
    process.once("message", message => { if (message === "stop") resolve(); });
  });
  console.log(JSON.stringify({ event: "node.stop", ...await node.stop({ mode: "drain", timeoutMs: 5000 }) }));
} finally { await session.close(); }
