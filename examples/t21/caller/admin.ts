import { connectHarness, HarnessError, type AdoptVersionRequest, type ResolveActionRequest, type CommandOperation, type ActionView, type HarnessSession, type Json } from "@dreamweaver_ai/agent/harness";
import { assertSameRequest, loadSaved, rememberCommand, required } from "./state.js";

export function connectAdmin() {
  return connectHarness({ endpoint: required("HARNESS_ENDPOINT"), tokenProvider: () => required("HARNESS_ADMIN_TOKEN") });
}

async function checkOriginalCommand(session: HarnessSession, requestKey: string, operation: CommandOperation) {
  const receipt = await session.client.getCommand({ requestKey }, { timeoutMs: 2000 });
  if (receipt && receipt.operation !== operation) throw new Error("Journal refers to another command operation");
  if (receipt?.status === "rejected") {
    if (receipt.error) throw new HarnessError(receipt.error);
    throw new Error("Original command was rejected");
  }
  // Same-request replay obtains the typed receipt, including when already applied.
  // null/pending does not prove that the original command cannot commit.
}

export async function adopt(session: HarnessSession, name: string, version: string, evidence: Json) {
  const saved = loadSaved<AdoptVersionRequest>(session, name);
  if (saved) {
    assertSameRequest(name, saved, { ...saved, kind: "capacity", ref: { id: "t21.process-text", version }, evidence });
    await checkOriginalCommand(session, saved.requestKey, "adoptVersion");
    return session.admin.adoptVersion(saved, { timeoutMs: 5000 });
  }
  const pointer = await session.client.getVersion({ kind: "capacity", id: "t21.process-text" });
  const command = rememberCommand(session, name, { kind: "capacity" as const,
    ref: { id: "t21.process-text", version }, expectedRevision: pointer.revision, evidence });
  return session.admin.adoptVersion(command, { timeoutMs: 5000 });
}

export async function cancel(session: HarnessSession, name: string, runID: string) {
  const command = rememberCommand(session, name, { runID, reason: "Caller requests cancellation; external effects require separate verification" });
  return session.client.requestCancel(command, { timeoutMs: 5000 });
}

export async function recheck(session: HarnessSession, name: string, action: ActionView) {
  const command = rememberCommand(session, name, { actionID: action.id, expectedRevision: action.revision,
    reason: "Query the provider receipt for this original Action; do not execute again" });
  return session.admin.recheckAction(command, { timeoutMs: 5000 });
}

// Fetch independent evidence with a separate provider audit credential before settle.
export async function settleFromReceipt(session: HarnessSession, name: string, action: ActionView) {
  const saved = loadSaved<ResolveActionRequest>(session, name);
  if (saved) {
    const evidence = saved.evidence as { receipt?: { actionID?: string; version?: string; input?: Json } } | null;
    if (saved.actionID !== action.id || saved.resolution.kind !== "settle"
        || evidence?.receipt?.actionID !== action.id || evidence.receipt.version !== action.request.target.version
        || evidence.receipt.input !== action.request.input) throw new Error(`Journal '${name}' belongs to a different Action or resolution`);
    await checkOriginalCommand(session, saved.requestKey, "resolveAction");
    return session.admin.resolveAction(saved, { timeoutMs: 5000 });
  }
  const response = await fetch(`${required("EFFECT_ENDPOINT")}/audit/${encodeURIComponent(action.id)}`, {
    headers: { authorization: `Bearer ${required("EFFECT_AUDIT_TOKEN")}` }, signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new Error(`Independent evidence unavailable: HTTP ${response.status}`);
  const r = await response.json() as { id: string; actionID: string; version: string; input: string; output: string } | null;
  if (!r || typeof r.id !== "string" || typeof r.output !== "string" || r.actionID !== action.id
    || r.version !== action.request.target.version || r.input !== action.request.input) throw new Error("Independent receipt does not match the fixed Action");
  const command = rememberCommand(session, name, {
    actionID: action.id, expectedRevision: action.revision,
    resolution: { kind: "settle" as const, result: { kind: "succeeded" as const, value: r.output },
      measurements: [{ name: "operator.receipt_checks", value: 1, unit: "query" }] },
    evidence: { source: "independent-effect-service-audit", receipt: r },
  });
  return session.admin.resolveAction(command, { timeoutMs: 5000 });
}
