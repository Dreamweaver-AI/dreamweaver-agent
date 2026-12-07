import { pathToFileURL } from "node:url";
import { HarnessError, type HarnessSession, type Json } from "@dreamweaver_ai/agent/harness";
import { connectCaller, request, saveRunID, waitForRun } from "./state.js";

export async function submitText(session: HarnessSession, name = "normal", input = "  hello harness  ", config: Json = {}) {
  const saved = request(session, name, input, config); // Durable before submit.
  const receipt = await session.client.submit(saved, { timeoutMs: 5000 });
  saveRunID(session, name, saved.requestKey, receipt.runID);
  return waitForRun(session, saved.requestKey, receipt.runID);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const session = await connectCaller();
  try {
    const result = await submitText(session);
    console.log(JSON.stringify(result, null, 2));
    if (result.state !== "completed" || result.run?.outcome?.kind !== "succeeded") process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof HarnessError ? error.info : error);
    console.error("Original request remains in T21_JOURNAL; use recover.js with the same journal name.");
    process.exitCode = 1;
  } finally { await session.close(); }
}
