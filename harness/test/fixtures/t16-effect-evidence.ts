import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const snapshot = (value: Row[string]) => JSON.parse(value as string) as Record<string, any>;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Export only an allowlist of coordinator identities and states. The original
 * domain database includes a cursor-signing secret and must never be copied. */
export function archiveEffectEvidence(directory: string, target: string): void {
  const db = new DatabaseSync(join(directory, "coordinator.sqlite"));
  let result: Record<string, unknown>;
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const rows = (sql: string) => db.prepare(sql).all() as Row[];
    const domain = rows("SELECT domain_id,protocol_version,coordinator_epoch FROM domain")[0];
    const runs = rows("SELECT id,principal_id,revision,frame_count,snapshot_json,core_json FROM runs ORDER BY id").map(row => {
      const view = snapshot(row.snapshot_json), core = row.core_json ? snapshot(row.core_json) : null;
      return { id: row.id, principalID: row.principal_id, revision: row.revision, frameCount: row.frame_count,
        rootID: view.rootID, parentActionID: view.parentActionID, lifecycle: view.lifecycle, rootActionCount: view.rootActionCount,
        outcomeKind: view.outcome?.kind ?? null, blockedCode: view.blocked?.code ?? null, cancelRequested: view.cancelRequested,
        completedAt: view.completedAt, coreState: core?.state ?? null };
    });
    const actions = rows("SELECT id,run_id,action_key,revision,epoch,snapshot_json FROM actions ORDER BY creation_sequence").map(row => {
      const view = snapshot(row.snapshot_json), attempt = view.latestAttempt, observation = view.latestObservation;
      return { id: row.id, runID: row.run_id, actionKey: row.action_key, revision: row.revision, epoch: row.epoch,
        kind: view.request?.kind, target: view.request?.target, status: view.status, executionCount: view.executionCount,
        checkpointRevision: view.checkpoint?.revision, outcomeKind: view.outcome?.kind ?? null, blockedCode: view.blocked?.code ?? null,
        cancelRequested: view.cancelRequested, settledAt: view.settledAt, recheckRequested: view.recheckRequested,
        latestAttempt: attempt ? { id: attempt.id, number: attempt.number, nodeID: attempt.nodeID, recovering: attempt.recovering,
          mode: attempt.mode, executeDispatched: attempt.executeDispatched, startedAt: attempt.startedAt, finishedAt: attempt.finishedAt } : null,
        latestObservation: observation ? { id: observation.id, attemptID: observation.attemptID, source: observation.source,
          observedAt: observation.observedAt, resultKind: observation.result?.kind ?? null, validated: observation.validated,
          validationErrorCode: observation.validationError?.code ?? null, acceptedAsOutcome: observation.acceptedAsOutcome } : null };
    });
    const frames = rows("SELECT id,run_id,number,state,input_json FROM frames ORDER BY run_id,number").map(row => {
      const input = row.input_json as string;
      return { id: row.id, runID: row.run_id, number: row.number, state: row.state, inputSHA256: digest(input), wakeKind: snapshot(input).wake?.kind ?? null };
    });
    const reports = rows("SELECT r.id,r.action_id,r.attempt_id,r.phase,r.received_at,r.report_json,r.authority_json,p.state processing_state FROM action_reports r JOIN report_processing p ON p.report_id=r.id ORDER BY r.received_at,r.id").map(row => ({
      id: row.id, actionID: row.action_id, attemptID: row.attempt_id, phase: row.phase, receivedAt: row.received_at,
      reportSHA256: digest(row.report_json as string), authorityPresent: row.authority_json !== null, processingState: row.processing_state }));
    result = { integrityCheck: db.prepare("PRAGMA integrity_check").get()?.integrity_check, domain, runs, actions, frames, reports,
      attempts: rows("SELECT a.id,a.action_id,a.number,a.epoch,a.node_id,a.incarnation,a.started_at,s.mode,s.recovering,s.stage,s.execute_dispatched,s.dispatch_request_id FROM business_attempts a JOIN action_attempt_state s ON s.attempt_id=a.id ORDER BY a.action_id,a.number"),
      leases: rows("SELECT kind,subject_id,epoch,node_id,incarnation,expires_at,released,attempt_id,attempt_number FROM business_leases ORDER BY kind,subject_id"),
      facts: rows("SELECT id,run_id,action_id FROM facts ORDER BY id"), waits: rows("SELECT id,run_id,frame_id,deadline_at,winner,resumed_frame_id FROM waits ORDER BY id"),
      commands: rows("SELECT principal_id,request_key,operation,status,created_at,updated_at FROM commands ORDER BY created_at,principal_id,request_key"),
      history: rows("SELECT sequence,operation_id,type,subject_id,at FROM history WHERE type LIKE 'core.%' OR type LIKE 'run.%' OR type LIKE 'action.%' OR type LIKE 'attempt.%' OR type LIKE 'checkpoint.%' OR type LIKE 'wait.%' ORDER BY sequence") };
  } finally { db.close(); }
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(target);
  writeFileSync(join(target, "coordinator-redacted.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  copyFileSync(join(directory, "provider.sqlite"), join(target, "provider.sqlite"));
  const resources = join(directory, "resources");
  if (existsSync(resources)) cpSync(resources, join(target, "resources"), { recursive: true, errorOnExist: true, force: false });
}
