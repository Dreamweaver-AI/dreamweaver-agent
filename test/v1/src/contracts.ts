import type { CoreSnapshot } from "../../../core/src/types.js"
import type { TransitionProposal, ConfirmationDecision } from "../../../core/src/confirmation.js"

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Ref = { id: string; version: string }
export interface Lease { owner: string; epoch: number; expiresAt: number }
export interface Continuation { entry: string; state: Json }
export type ActionRequest = { key: string; kind: "capacity" | "agent"; target: Ref; input: Json }
export interface Outcome { kind: "succeeded" | "failed" | "cancelled"; value: Json; reason?: string }
export interface Fact { actionID: string; outcome: Outcome }
export interface Wait { id: string; actionIDs: string[]; deadline: number | null; winner: "results" | "timeout" | null }
export interface RunRecord {
  id: string; principal: string; agent: Ref; input: Json; continuation: Continuation;
  snapshot: CoreSnapshot | null; revision: number; epoch: number; lease: Lease | null;
  wait: Wait | null; result: Outcome | null; parentActionID: string | null;
  rootID: string; depth: number; actionCount: number; cancelRequested: boolean; recoveryReason: string | null;
}
export interface Attempt { id: string; lease: Lease; recovering: boolean }
export interface ActionRecord {
  id: string; runID: string; request: ActionRequest; revision: number; epoch: number;
  status: "accepted" | "running" | "settled"; lease: Lease | null; attempt: Attempt | null;
  checkpoint: Json; outcome: Outcome | null; recoveryReason: string | null;
  cancelRequested: boolean; remoteRunID: string | null;
}
export interface RunClaim { run: RunRecord; lease: Lease; facts: Fact[]; timedOut: boolean }
export interface ActionClaim { action: ActionRecord; attempt: Attempt }
export type Decision =
  | { kind: "dispatch"; continuation: Continuation; actions: ActionRequest[]; waitFor?: string[]; timeoutMs?: number }
  | { kind: "complete"; outcome: Outcome }
export interface AgentDriver { ref: Ref; advance(run: RunRecord, facts: Fact[], timedOut: boolean): Decision | Promise<Decision> }
export interface CapacityContext {
  actionID: string; attemptID: string; signal: AbortSignal; checkpoint: Json;
  saveCheckpoint(value: Json): Promise<void>; reportProgress(value: Json): void;
}
export type Reconciliation = { kind: "completed"; output: Json } | { kind: "retry" } | { kind: "unresolved"; reason: string }
export interface Capacity {
  ref: Ref; validate(input: Json): void; validateOutput?(output: Json): void;
  execute(input: Json, context: CapacityContext): Promise<Json>;
  reconcile?(input: Json, context: CapacityContext): Promise<Reconciliation>;
}
export type Message =
  | { type: "Invoke"; actionID: string }
  | { type: "Accepted"; actionID: string; remoteRunID: string }
  | { type: "Result"; actionID: string; outcome: Outcome; remoteRunID: string | null }
  | { type: "Cancel"; actionID: string }
  | { type: "Query"; actionID: string }
export interface Envelope { id: string; message: Message; delivered: boolean }
export interface Registration { nodeID: string; agents: Ref[]; capacities: Ref[]; expiresAt: number }
export interface Config { leaseMs: number; registrationMs: number; maxDepth: number; maxActions: number }
export const defaults: Config = { leaseMs: 30_000, registrationMs: 90_000, maxDepth: 16, maxActions: 256 }
export interface RuntimeAPI {
  register(nodeID: string, agents: Ref[], capacities: Ref[]): Promise<void>;
  createRun(agent: Ref, input: Json, requestKey: string): Promise<RunRecord>;
  getRun(id: string): Promise<RunRecord>;
  getAction(id: string): Promise<ActionRecord>;
  listActions(runID?: string): Promise<ActionRecord[]>;
  claimRun(owner: string, agents: Ref[]): Promise<RunClaim | null>;
  activateRun(id: string, lease: Lease): Promise<RunRecord>;
  commitDecision(id: string, lease: Lease, revision: number, decision: Decision): Promise<RunRecord>;
  pauseRun(id: string, lease: Lease, reason: string): Promise<void>;
  retryRun(id: string, revision: number, evidence: string): Promise<void>;
  claimAction(owner: string, capacities: Ref[]): Promise<ActionClaim | null>;
  renew(kind: "run" | "action", id: string, lease: Lease): Promise<Lease>;
  saveCheckpoint(id: string, lease: Lease, value: Json): Promise<void>;
  settleAction(id: string, lease: Lease, outcome: Outcome): Promise<void>;
  pauseAction(id: string, lease: Lease, reason: string): Promise<void>;
  requestCancel(runID: string): Promise<RunRecord>;
  resolveAction(id: string, revision: number, resolution: { kind: "retry" } | { kind: "result"; outcome: Outcome }, evidence: string): Promise<void>;
  pending(): Promise<Envelope[]>;
  deliver(id: string): Promise<void>;
  adopt(kind: "agent" | "capacity", ref: Ref, evidence: string): Promise<void>;
  resolveVersion(kind: "agent" | "capacity", id: string): Promise<Ref>;
}
export interface RecoveryPersistence {
  prepare(proposal: TransitionProposal): Promise<void>;
  confirm(proposal: TransitionProposal): Promise<ConfirmationDecision>;
  decision(operationID: string): Promise<ConfirmationDecision>;
}
export function refKey(ref: Ref): string { return JSON.stringify([ref.id, ref.version]) }
