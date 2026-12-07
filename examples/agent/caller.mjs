// Independent caller: no target module and no provider SDK/credentials.
import { readFile, writeFile } from "node:fs/promises";
import { createAgentClient, AgentClientError } from "@dreamweaver_ai/agent";
import { connectHarness } from "@dreamweaver_ai/agent/harness";

const [endpoint, id = "example.assistant", version = "1", identityPath = "agent-request.json", task = "Use echo to repeat hello."] = process.argv.slice(2);
const session = await connectHarness({ endpoint, tokenProvider: () => process.env.HARNESS_TOKEN ?? "example-caller" });
try {
  let saved;
  try { saved = JSON.parse(await readFile(identityPath, "utf8")); }
  catch (e) {
    if (e.code !== "ENOENT") throw e;
    saved = { requestKey: process.env.AGENT_REQUEST_KEY ?? "example-task-1", input: task };
    await writeFile(identityPath, JSON.stringify(saved, null, 2), { flag: "wx" });
  }
  const client = createAgentClient(session.client);
  // After an uncertain submission, recover by the SAME persisted key first.
  let runID = saved.runID ?? (await session.client.getRunByRequestKey({ requestKey: saved.requestKey }))?.id;
  if (!runID) {
    const command = await session.client.getCommand({ requestKey: saved.requestKey });
    if (command?.status === "pending") throw new Error(`Original command is pending: ${saved.requestKey}`);
    runID = (await client.agent({ id, version }).start({ requestKey: saved.requestKey, input: saved.input })).id;
  }
  saved.runID = runID; await writeFile(identityPath, JSON.stringify(saved, null, 2));
  const result = await client.run(runID).wait({ timeoutMs: Number(process.env.AGENT_WAIT_MS ?? 60000), poll: { initialMs: 20, maxMs: 100 } });
  console.log(JSON.stringify({ pid: process.pid, requestKey: saved.requestKey, runID, result }));
} catch (e) {
  if (e instanceof AgentClientError) console.error(JSON.stringify({ operation: e.operation, phase: e.phase, requestKey: e.requestKey, runID: e.runID, error: e.harness }));
  else console.error(e.message);
  process.exitCode = 1;
} finally { await session.close(); }
