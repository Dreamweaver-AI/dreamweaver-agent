import { writeFile } from "node:fs/promises";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { createAgentClient } from "@dreamweaver_ai/agent";
import { exportAgentRun } from "../../Lab/export-agent.js";

const [endpoint, operation, id, requestKey, evidence] = process.argv.slice(2);
const session = await connectHarness({ endpoint: endpoint!, tokenProvider: () => process.env.HARNESS_TOKEN ?? "example-admin" });
try {
  if (operation === "export") { await writeFile(id!, JSON.stringify(await exportAgentRun(session.client, requestKey!, evidence ?? "example/1"), null, 2)); }
  else if (operation === "children") {
    let cursor: string | undefined;
    do { const page = await session.client.listActions({ runID: id!, ...(cursor ? { cursor } : {}) });
      for (const action of page.items) if (action.remoteRunID) console.log(JSON.stringify({ actionID: action.id, remoteRunID: action.remoteRunID, directChild: await createAgentClient(session.client).run(action.remoteRunID).wait({ timeoutMs: 500 }) }));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  } else if (operation === "cancel") console.log(await createAgentClient(session.client).run(id!).cancel({ requestKey: requestKey!, reason: evidence }));
  else {
    const action = await session.client.getAction({ actionID: id! });
    if (operation === "recheck") console.log(await session.admin.recheckAction({ requestKey: requestKey!, actionID: id!, expectedRevision: action.revision, reason: evidence ?? "Inspect unknown model outcome" }));
    else if (operation === "accept-model-risk" && evidence && process.env.ACCEPT_DUPLICATE_CHARGES === "yes") console.log(await session.admin.resolveAction({ requestKey: requestKey!, actionID: id!, expectedRevision: action.revision, resolution: { kind: "allow_model_retry", acceptDuplicateCharges: true }, evidence: { reviewAndReason: evidence } }));
    else throw new Error("Use recheck, children, cancel, export, or accept-model-risk with ACCEPT_DUPLICATE_CHARGES=yes and a review reason");
  }
} finally { await session.close(); }
