import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { HarnessSession, SubmitRequest } from "@dreamweaver_ai/agent/harness";
import { connectCaller, loadSaved, saveRunID, waitForRun } from "./state.js";

// Use after a lost response or a new caller process; never generate a replacement key.
export async function recoverSubmission(session: HarnessSession, name: string) {
  const saved = loadSaved<SubmitRequest>(session, name);
  if (!saved) throw new Error(`No saved submission named '${name}'`);
  if (!saved.agent || !("input" in saved)) throw new Error("Journal does not contain a submission");
  for (let query = 0; query < 3; query++) {
    const command = await session.client.getCommand({ requestKey: saved.requestKey }, { timeoutMs: 2000 });
    console.log(JSON.stringify({ event: "command.query", requestKey: saved.requestKey, command }));
    if (command?.status === "rejected") throw new Error(`Original command rejected: ${command.error?.code}`);
    const run = await session.client.getRunByRequestKey({ requestKey: saved.requestKey }, { timeoutMs: 2000 });
    if (run) {
      saveRunID(session, name, saved.requestKey, run.id);
      return waitForRun(session, saved.requestKey, run.id);
    }
    // Neither null nor pending proves that the original command cannot commit.
    await delay(100 * 2 ** query);
  }
  const receipt = await session.client.submit(saved, { timeoutMs: 5000 });
  saveRunID(session, name, saved.requestKey, receipt.runID);
  return waitForRun(session, saved.requestKey, receipt.runID);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const session = await connectCaller();
  try {
    const result = await recoverSubmission(session, process.argv[2] ?? "normal");
    console.log(JSON.stringify(result, null, 2));
    if (result.state !== "completed" || result.run?.outcome?.kind !== "succeeded") process.exitCode = 1;
  }
  finally { await session.close(); }
}
