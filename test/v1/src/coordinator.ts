import { randomUUID } from "node:crypto"
import { createRunCore, restoreRunCore, type RunCore } from "../../../core/src/run-core.js"
import type { TransitionProposal, ConfirmationDecision } from "../../../core/src/confirmation.js"
import type { CoreSnapshot } from "../../../core/src/types.js"
import { restoreActiveForSuspension } from "./recovery.js"
import { Persistence } from "./persistence.js"
import { canonical, check, copy, digest } from "./json.js"
import { defaults, refKey, type ActionClaim, type ActionRecord, type ActionRequest, type Config, type Decision, type Envelope, type Fact, type Json, type Lease, type Message, type Outcome, type Ref, type Registration, type RunClaim, type RunRecord, type RuntimeAPI } from "./contracts.js"

interface Operation { proposal: TransitionProposal; epoch: number; decision: ConfirmationDecision }
interface CoordinatorOptions {
  clock?: () => number; config?: Partial<Config>;
  authorize?: (request: ActionRequest, run: RunRecord) => boolean;
}

/** Single authority. All conditional writes occur inside this service's SQLite transaction. */
export class Coordinator implements RuntimeAPI {
  readonly persistence: Persistence
  readonly config: Config
  private clock: () => number
  private authorize: NonNullable<CoordinatorOptions["authorize"]>
  private cores = new Map<string, { epoch: number; core: RunCore }>()
  private activations = new Map<string, { epoch: number; pending: Promise<RunRecord> }>()

  constructor(path: string, options: CoordinatorOptions = {}) {
    this.persistence = new Persistence(path)
    this.clock = options.clock ?? Date.now
    this.config = { ...defaults, ...options.config }
    for (const value of Object.values(this.config)) check(Number.isSafeInteger(value) && value > 0, "INVALID_CONFIG")
    this.authorize = options.authorize ?? (() => true)
  }
  close(): void { this.persistence.close() }
  private required<T>(kind: string, id: string): T {
    const value = this.persistence.get<T>(kind, id)
    check(value, `NOT_FOUND:${kind}:${id}`)
    return value
  }
  private run(id: string): RunRecord { return this.required<RunRecord>("run", id) }
  private action(id: string): ActionRecord { return this.required<ActionRecord>("action", id) }
  private budget(run: RunRecord): number { return this.required<{ count: number }>("budget", run.rootID).count }
  private publicRun(run: RunRecord): RunRecord { return { ...copy(run), actionCount: this.budget(run) } }
  private assertLease(record: { lease: Lease | null }, lease: Lease): void {
    check(record.lease && record.lease.owner === lease.owner && record.lease.epoch === lease.epoch && record.lease.expiresAt > this.clock(), "STALE_LEASE")
  }
  private audit(type: string, data: unknown): void { this.persistence.put("audit", randomUUID(), { type, at: this.clock(), data }) }
  private fenceOperations(runID: string, epoch: number): void {
    for (const operation of this.persistence.list<Operation>("operation")) {
      if (operation.proposal.after.runID === runID && operation.epoch < epoch && operation.decision === "unknown") {
        operation.decision = "rejected"
        this.persistence.put("operation", operation.proposal.operationID, operation)
      }
    }
  }
  private enqueue(id: string, message: Message): void {
    const old = this.persistence.get<Envelope>("outbox", id)
    if (old) { check(canonical(old.message) === canonical(message), "MESSAGE_CONFLICT"); return }
    this.persistence.put("outbox", id, { id, message, delivered: false })
  }
  private notify(action: ActionRecord): void {
    check(action.outcome, "MISSING_OUTCOME")
    this.enqueue(`result:${action.id}`, { type: "Result", actionID: action.id, outcome: action.outcome, remoteRunID: action.remoteRunID })
  }
  private newRun(id: string, agent: Ref, input: Json, parent: ActionRecord | null): RunRecord {
    const parentRun = parent ? this.run(parent.runID) : null
    const run: RunRecord = {
      id, agent: copy(agent), input: copy(input), principal: parentRun?.principal ?? "reference-domain",
      continuation: { entry: "start", state: null }, snapshot: null, revision: 0, epoch: 0,
      lease: null, wait: null, result: null, parentActionID: parent?.id ?? null,
      rootID: parentRun?.rootID ?? id, depth: parentRun ? parentRun.depth + 1 : 0,
      actionCount: 0, cancelRequested: false, recoveryReason: null,
    }
    check(run.depth <= this.config.maxDepth, "MAX_DEPTH")
    if (!parent) this.persistence.put("budget", id, { count: 0 })
    this.persistence.put("run", id, run)
    return run
  }
  async register(nodeID: string, agents: Ref[], capacities: Ref[]): Promise<void> {
    check(nodeID.trim(), "INVALID_NODE")
    for (const ref of [...agents, ...capacities]) check(ref.id.trim() && ref.version.trim(), "INVALID_REF")
    this.persistence.put("registration", nodeID, { nodeID, agents: copy(agents), capacities: copy(capacities), expiresAt: this.clock() + this.config.registrationMs } satisfies Registration)
  }
  async createRun(agent: Ref, input: Json, requestKey: string): Promise<RunRecord> {
    check(requestKey.trim() && agent.id.trim() && agent.version.trim(), "INVALID_REQUEST")
    return this.persistence.transaction(() => {
      const fingerprint = digest({ agent, input })
      const old = this.persistence.get<{ fingerprint: string; runID: string }>("request", requestKey)
      if (old) { check(old.fingerprint === fingerprint, "REQUEST_CONFLICT"); return this.publicRun(this.run(old.runID)) }
      const id = randomUUID()
      const run = this.newRun(id, agent, input, null)
      this.persistence.put("request", requestKey, { fingerprint, runID: id })
      return this.publicRun(run)
    })
  }
  async getRun(id: string): Promise<RunRecord> { return this.publicRun(this.run(id)) }
  async getAction(id: string): Promise<ActionRecord> { return this.action(id) }
  async listActions(runID?: string): Promise<ActionRecord[]> { return this.persistence.list<ActionRecord>("action").filter(action => runID === undefined || action.runID === runID) }
  private registration(owner: string): Registration {
    const record = this.required<Registration>("registration", owner)
    check(record.expiresAt > this.clock(), "REGISTRATION_EXPIRED")
    return record
  }
  private facts(run: RunRecord): Fact[] {
    return (run.wait?.actionIDs ?? []).flatMap(id => {
      const fact = this.persistence.get<Fact>("inbox", `${run.id}:${id}`)
      return fact ? [fact] : []
    })
  }
  async claimRun(owner: string, agents: Ref[]): Promise<RunClaim | null> {
    return this.persistence.transaction(() => {
      const registration = this.registration(owner)
      const supported = new Set(agents.filter(ref => registration.agents.some(item => refKey(item) === refKey(ref))).map(refKey))
      for (const run of this.persistence.list<RunRecord>("run")) {
        if (run.result || run.recoveryReason || !supported.has(refKey(run.agent)) || (run.lease && run.lease.expiresAt > this.clock())) continue
        const facts = this.facts(run)
        if (run.wait && !run.wait.winner && !run.cancelRequested) {
          if (facts.length === run.wait.actionIDs.length) run.wait.winner = "results"
          else if (run.wait.deadline !== null && run.wait.deadline <= this.clock()) run.wait.winner = "timeout"
          else continue
          run.revision++
        }
        run.epoch++
        run.lease = { owner, epoch: run.epoch, expiresAt: this.clock() + this.config.leaseMs }
        this.persistence.put("run", run.id, run)
        // After fencing, an uncommitted old-epoch proposal can never arrive late.
        this.fenceOperations(run.id, run.epoch)
        return { run: this.publicRun(run), lease: run.lease, facts: run.wait?.winner === "timeout" ? [] : facts, timedOut: run.wait?.winner === "timeout" }
      }
      return null
    })
  }

  private confirm(id: string, lease: Lease, update?: (run: RunRecord) => void) {
    return async (proposal: TransitionProposal): Promise<ConfirmationDecision> => {
      try {
        return this.persistence.transaction(() => {
          const previous = this.persistence.get<Operation>("operation", proposal.operationID)
          if (previous && previous.decision !== "unknown") return previous.decision
          const run = this.run(id)
          this.assertLease(run, lease)
          check(proposal.after.runID === id && canonical(run.snapshot) === canonical(proposal.before), "SNAPSHOT_CONFLICT")
          update?.(run)
          run.snapshot = copy(proposal.after)
          run.revision++
          this.persistence.put("run", id, run)
          this.persistence.put("operation", proposal.operationID, { proposal: copy(proposal), epoch: lease.epoch, decision: "accepted" } satisfies Operation)
          return "accepted" as const
        })
      } catch (error) {
        // This service's transaction has finished rolling back; no delayed write remains.
        this.persistence.transaction(() => {
          const old = this.persistence.get<Operation>("operation", proposal.operationID)
          if (old?.decision === "accepted") throw error
          this.persistence.put("operation", proposal.operationID, { proposal: copy(proposal), epoch: lease.epoch, decision: "rejected" } satisfies Operation)
          this.audit("transition-rejected", { operationID: proposal.operationID, reason: String(error) })
        })
        return "rejected"
      }
    }
  }
  private async suspended(run: RunRecord, lease: Lease): Promise<CoreSnapshot> {
    check(run.snapshot, "NOT_STARTED")
    if (run.snapshot.state === "suspended" || run.snapshot.state === "completed") return run.snapshot
    const pending = this.persistence.list<Operation>("operation").find(item => item.proposal.after.runID === run.id && item.epoch === lease.epoch && item.decision === "unknown")
    const bridge = restoreActiveForSuspension(run.snapshot, {
      prepare: async proposal => {
        this.persistence.transaction(() => {
          const current = this.run(run.id)
          this.assertLease(current, lease)
          check(canonical(current.snapshot) === canonical(proposal.before), "SNAPSHOT_CONFLICT")
          const old = this.persistence.list<Operation>("operation").find(item => item.proposal.after.runID === run.id && item.decision === "unknown" && item.proposal.operationID !== proposal.operationID)
          check(!old, "PENDING_TRANSITION")
          this.persistence.put("operation", proposal.operationID, { proposal, epoch: lease.epoch, decision: "unknown" } satisfies Operation)
        })
      },
      confirm: this.confirm(run.id, lease),
      decision: async operationID => this.persistence.get<Operation>("operation", operationID)?.decision ?? "unknown",
    }, pending?.proposal)
    if (pending) await bridge.resolve()
    return bridge.suspend()
  }
  async activateRun(id: string, lease: Lease): Promise<RunRecord> {
    this.assertLease(this.run(id), lease)
    const current = this.activations.get(id)
    if (current?.epoch === lease.epoch) return copy(await current.pending)
    const pending = this.activateOwnedRun(id, lease)
    this.activations.set(id, { epoch: lease.epoch, pending })
    try { return copy(await pending) }
    finally { if (this.activations.get(id)?.pending === pending) this.activations.delete(id) }
  }
  private async activateOwnedRun(id: string, lease: Lease): Promise<RunRecord> {
    let run = this.run(id)
    this.assertLease(run, lease)
    check(!run.result && !run.cancelRequested, "RUN_TERMINAL_OR_CANCELLED")
    const cached = this.cores.get(id)
    if (cached?.epoch === lease.epoch && canonical(cached.core.getSnapshot()) === canonical(run.snapshot)) return this.publicRun(run)
    let core: RunCore
    if (run.snapshot === null) {
      core = createRunCore(id)
      this.cores.set(id, { core, epoch: lease.epoch })
      await core.start(this.confirm(id, lease))
    } else {
      const snapshot = await this.suspended(run, lease)
      check(snapshot.state !== "completed", "RUN_TERMINAL")
      core = restoreRunCore(snapshot)
      this.cores.set(id, { core, epoch: lease.epoch })
      await core.resume(this.confirm(id, lease))
    }
    run = this.run(id)
    this.assertLease(run, lease)
    check(run.snapshot?.state === "started" || run.snapshot?.state === "resumed", "ACTIVATION_CONFLICT")
    return this.publicRun(run)
  }
  private validateDecision(run: RunRecord, decision: Decision): void {
    canonical(decision)
    if (decision.kind === "complete") { check(["succeeded", "failed", "cancelled"].includes(decision.outcome.kind), "INVALID_OUTCOME"); return }
    check(decision.kind === "dispatch" && typeof decision.continuation.entry === "string", "INVALID_DECISION")
    check(decision.timeoutMs === undefined || (Number.isFinite(decision.timeoutMs) && decision.timeoutMs >= 0), "INVALID_TIMEOUT")
    check(new Set(decision.actions.map(action => action.key)).size === decision.actions.length, "DUPLICATE_ACTION_KEY")
    for (const request of decision.actions) {
      check(request.key.trim() && request.target.id.trim() && request.target.version.trim() && ["capacity", "agent"].includes(request.kind), "INVALID_ACTION")
      check(this.authorize(copy(request), copy(run)), "DENIED")
      if (request.kind === "agent") check(run.depth < this.config.maxDepth, "MAX_DEPTH")
    }
  }
  private admit(run: RunRecord, decision: Extract<Decision, { kind: "dispatch" }>): void {
    const ids = new Map<string, string>()
    const budget = this.required<{ count: number }>("budget", run.rootID)
    for (const request of decision.actions) {
      check(this.authorize(copy(request), copy(run)), "DENIED")
      const id = `a-${digest([run.id, request.key]).slice(0, 32)}`
      ids.set(request.key, id)
      const old = this.persistence.get<ActionRecord>("action", id)
      if (old) { check(canonical(old.request) === canonical(request), "REQUEST_CONFLICT"); continue }
      check(++budget.count <= this.config.maxActions, "MAX_ACTIONS")
      const action: ActionRecord = { id, runID: run.id, request: copy(request), revision: 0, epoch: 0, status: "accepted", lease: null, attempt: null, checkpoint: null, outcome: null, recoveryReason: null, cancelRequested: false, remoteRunID: null }
      this.persistence.put("action", id, action)
      if (request.kind === "agent") this.enqueue(`invoke:${id}`, { type: "Invoke", actionID: id })
    }
    this.persistence.put("budget", run.rootID, budget)
    const waiting = (decision.waitFor ?? decision.actions.map(action => action.key)).map(key => ids.get(key) ?? key)
    check(waiting.length > 0 && new Set(waiting).size === waiting.length, "INVALID_WAIT")
    for (const id of waiting) check(this.action(id).runID === run.id, "FOREIGN_ACTION_WAIT")
    run.continuation = copy(decision.continuation)
    run.wait = { id: randomUUID(), actionIDs: waiting, deadline: decision.timeoutMs === undefined ? null : this.clock() + decision.timeoutMs, winner: null }
    run.lease = null
  }
  async commitDecision(id: string, lease: Lease, revision: number, decision: Decision): Promise<RunRecord> {
    const run = this.run(id)
    this.assertLease(run, lease)
    check(run.revision === revision && !run.result && !run.cancelRequested, "REVISION_CONFLICT")
    this.validateDecision(run, decision)
    const cached = this.cores.get(id)
    check(cached && cached.epoch === lease.epoch && canonical(cached.core.getSnapshot()) === canonical(run.snapshot), "ACTIVATE_REQUIRED")
    const confirm = this.confirm(id, lease, current => {
      check(current.revision === revision && !current.cancelRequested, "REVISION_CONFLICT")
      if (decision.kind === "dispatch") this.admit(current, decision)
      else {
        current.result = copy(decision.outcome)
        current.wait = null
        current.lease = null
        if (current.parentActionID) this.enqueue(`remote-result:${current.id}`, { type: "Result", actionID: current.parentActionID, outcome: decision.outcome, remoteRunID: current.id })
      }
    })
    if (decision.kind === "dispatch") {
      check(run.snapshot?.executionToken, "ACTIVE_REQUIRED")
      await cached.core.suspend(run.snapshot.executionToken, confirm)
    } else await cached.core.complete({ executionToken: run.snapshot?.executionToken ?? null, outcome: decision.outcome.kind }, confirm)
    this.cores.delete(id)
    return this.publicRun(this.run(id))
  }
  async pauseRun(id: string, lease: Lease, reason: string): Promise<void> {
    this.persistence.transaction(() => { const run = this.run(id); this.assertLease(run, lease); run.recoveryReason = reason; run.lease = null; run.revision++; this.persistence.put("run", id, run); this.audit("run-paused", { id, reason }) })
    this.cores.delete(id)
  }
  async retryRun(id: string, revision: number, evidence: string): Promise<void> {
    this.persistence.transaction(() => { const run = this.run(id); check(evidence.trim() && run.revision === revision && !run.result && run.recoveryReason, "INVALID_RESOLUTION"); run.recoveryReason = null; run.revision++; this.persistence.put("run", id, run); this.audit("run-retry", { id, evidence }) })
  }
  async claimAction(owner: string, capacities: Ref[]): Promise<ActionClaim | null> {
    return this.persistence.transaction(() => {
      const registration = this.registration(owner)
      const supported = capacities.filter(ref => registration.capacities.some(item => refKey(item) === refKey(ref)))
      const available = this.persistence.list<Registration>("registration").filter(item => item.expiresAt > this.clock()).flatMap(item => item.capacities)
      for (const action of this.persistence.list<ActionRecord>("action")) {
        if (action.request.kind !== "capacity" || action.outcome || action.recoveryReason || action.cancelRequested || (action.lease && action.lease.expiresAt > this.clock())) continue
        const target = action.request.target
        const exact = supported.some(ref => refKey(ref) === refKey(target))
        const missing = !available.some(ref => refKey(ref) === refKey(target)) && supported.some(ref => ref.id === target.id)
        if (!exact && !missing) continue
        const recovering = action.status === "running"
        action.epoch++
        action.lease = { owner, epoch: action.epoch, expiresAt: this.clock() + this.config.leaseMs }
        action.attempt = { id: randomUUID(), lease: action.lease, recovering }
        action.status = "running"
        action.revision++
        this.persistence.put("action", action.id, action)
        this.audit("attempt", { actionID: action.id, attempt: action.attempt })
        return { action, attempt: action.attempt }
      }
      return null
    })
  }
  async renew(kind: "run" | "action", id: string, lease: Lease): Promise<Lease> {
    return this.persistence.transaction(() => {
      const record = this.required<RunRecord | ActionRecord>(kind, id)
      this.assertLease(record, lease)
      record.lease!.expiresAt = this.clock() + this.config.leaseMs
      this.persistence.put(kind, id, record)
      return record.lease!
    })
  }
  async saveCheckpoint(id: string, lease: Lease, value: Json): Promise<void> {
    this.persistence.transaction(() => { const action = this.action(id); this.assertLease(action, lease); check(!action.outcome, "ACTION_TERMINAL"); action.checkpoint = copy(value); action.revision++; this.persistence.put("action", id, action) })
  }
  async settleAction(id: string, lease: Lease, outcome: Outcome): Promise<void> {
    let stale = false
    this.persistence.transaction(() => {
      const action = this.action(id)
      try { this.assertLease(action, lease) } catch { stale = true; this.audit("late-outcome", { id, attemptEpoch: lease.epoch, outcome }); return }
      if (action.outcome || action.cancelRequested) { this.audit("late-outcome", { id, attemptEpoch: lease.epoch, outcome }); if (action.outcome) return }
      action.outcome = action.cancelRequested ? { kind: "cancelled", value: null, reason: "Cancellation does not undo external effects" } : copy(outcome)
      action.status = "settled"; action.lease = null; action.recoveryReason = null; action.revision++
      this.persistence.put("action", id, action)
      this.notify(action)
    })
    check(!stale, "STALE_LEASE")
  }
  async pauseAction(id: string, lease: Lease, reason: string): Promise<void> {
    this.persistence.transaction(() => { const action = this.action(id); this.assertLease(action, lease); if (action.outcome) return; action.recoveryReason = reason; action.lease = null; action.revision++; this.persistence.put("action", id, action); this.audit("action-paused", { id, reason }) })
  }
  async resolveAction(id: string, revision: number, resolution: { kind: "retry" } | { kind: "result"; outcome: Outcome }, evidence: string): Promise<void> {
    this.persistence.transaction(() => {
      const action = this.action(id)
      check(action.revision === revision && action.recoveryReason && !action.outcome && evidence.trim(), "INVALID_RESOLUTION")
      action.epoch++; action.lease = null; action.recoveryReason = null; action.revision++
      if (resolution.kind === "retry") { check(!action.cancelRequested, "ACTION_CANCELLED"); action.status = "accepted" }
      else { action.outcome = copy(resolution.outcome); action.status = "settled"; this.notify(action) }
      this.persistence.put("action", id, action)
      this.audit("action-resolution", { id, resolution, evidence })
    })
  }
  async requestCancel(id: string): Promise<RunRecord> {
    const lease = this.persistence.transaction(() => {
      const run = this.run(id)
      if (run.result) return null
      run.cancelRequested = true; run.recoveryReason = null; run.epoch++
      run.lease = { owner: "coordinator:cancel", epoch: run.epoch, expiresAt: this.clock() + this.config.leaseMs }
      run.revision++
      this.persistence.put("run", id, run)
      this.fenceOperations(id, run.epoch)
      for (const action of this.persistence.list<ActionRecord>("action").filter(item => item.runID === id && !item.outcome)) {
        action.cancelRequested = true; action.revision++
        if (action.status === "accepted") { action.outcome = { kind: "cancelled", value: null }; action.status = "settled"; this.notify(action) }
        else action.recoveryReason = "CANCEL_REQUESTED_EXTERNAL_OUTCOME_UNKNOWN"
        if (action.request.kind === "agent") this.enqueue(`cancel:${action.id}`, { type: "Cancel", actionID: action.id })
        this.persistence.put("action", action.id, action)
      }
      return run.lease
    })
    if (!lease) return this.publicRun(this.run(id))
    this.cores.delete(id)
    let run = this.run(id)
    let core: RunCore
    if (!run.snapshot) { core = createRunCore(id); await core.start(this.confirm(id, lease)) }
    else core = restoreRunCore(await this.suspended(run, lease))
    run = this.run(id)
    const outcome: Outcome = { kind: "cancelled", value: null }
    await core.complete({ executionToken: core.getSnapshot()!.executionToken, outcome: "cancelled" }, this.confirm(id, lease, current => {
      current.result = outcome; current.wait = null; current.lease = null
      if (current.parentActionID) this.enqueue(`remote-result:${id}`, { type: "Result", actionID: current.parentActionID, outcome, remoteRunID: id })
    }))
    return this.publicRun(this.run(id))
  }
  async pending(): Promise<Envelope[]> { return this.persistence.list<Envelope>("outbox").filter(item => !item.delivered) }
  async deliver(id: string): Promise<void> {
    const cancelRunID = this.persistence.transaction(() => {
      const envelope = this.required<Envelope>("outbox", id)
      if (envelope.delivered) return null
      // The broker loads the canonical envelope, never trusts caller-supplied sender/payload.
      const message = envelope.message
      const action = this.action(message.actionID)
      let cancel: string | null = null
      if (message.type === "Invoke") {
        if (!action.cancelRequested && !action.outcome) {
          check(action.request.kind === "agent", "INVALID_INVOKE")
          const remoteID = action.remoteRunID ?? `remote-${digest(action.id).slice(0, 32)}`
          if (!action.remoteRunID) this.newRun(remoteID, action.request.target, action.request.input, action)
          action.remoteRunID = remoteID; action.status = "running"; action.revision++
          this.persistence.put("action", action.id, action)
          this.enqueue(`accepted:${action.id}`, { type: "Accepted", actionID: action.id, remoteRunID: remoteID })
        }
      } else if (message.type === "Result") {
        if (message.remoteRunID !== null) {
          const remote = this.run(message.remoteRunID)
          check(remote.parentActionID === action.id && canonical(remote.result) === canonical(message.outcome), "INVALID_REMOTE_RESULT")
          if (!action.outcome && !action.cancelRequested) { action.outcome = message.outcome; action.status = "settled"; action.revision++; this.persistence.put("action", action.id, action) }
          else if (action.cancelRequested) {
            this.audit("late-remote-outcome", { actionID: action.id, outcome: message.outcome })
            if (!action.outcome) {
              action.outcome = { kind: "cancelled", value: null, reason: "Remote cancellation does not undo effects" }
              action.status = "settled"; action.recoveryReason = null; action.lease = null; action.revision++; this.persistence.put("action", action.id, action)
            }
          }
        } else check(action.outcome && canonical(action.outcome) === canonical(message.outcome), "INVALID_RESULT")
        const run = this.run(action.runID)
        if (!this.persistence.get("inbox", `${run.id}:${action.id}`)) this.persistence.put("inbox", `${run.id}:${action.id}`, { actionID: action.id, outcome: action.outcome ?? message.outcome } satisfies Fact)
        // Deadline and delivery race through this same transaction boundary.
        if (!run.result && run.wait && !run.wait.winner && this.facts(run).length === run.wait.actionIDs.length) {
          run.wait.winner = "results"; run.revision++; this.persistence.put("run", run.id, run)
        }
      } else if (message.type === "Cancel") {
        action.cancelRequested = true; action.revision++; this.persistence.put("action", action.id, action)
        if (action.remoteRunID) {
          const remote = this.run(action.remoteRunID)
          if (!remote.result) { remote.cancelRequested = true; remote.recoveryReason = null; remote.revision++; this.persistence.put("run", remote.id, remote); cancel = remote.id }
        }
      } else if (message.type === "Accepted") check(action.remoteRunID === message.remoteRunID, "INVALID_ACCEPTED")
      else if (message.type === "Query") { if (action.outcome) this.enqueue(`query-result:${id}`, { type: "Result", actionID: action.id, outcome: action.outcome, remoteRunID: null }) }
      this.persistence.put("received", id, { type: message.type, actionID: action.id })
      envelope.delivered = true
      this.persistence.put("outbox", id, envelope)
      return cancel
    })
    if (cancelRunID) await this.requestCancel(cancelRunID)
  }
  async adopt(kind: "agent" | "capacity", ref: Ref, evidence: string): Promise<void> {
    check(evidence.trim() && ref.id.trim() && ref.version.trim(), "VALIDATION_REQUIRED")
    this.persistence.transaction(() => { this.persistence.put("version", `${kind}:${ref.id}`, ref); this.audit("version-adopted", { kind, ref, evidence }) })
  }
  async resolveVersion(kind: "agent" | "capacity", id: string): Promise<Ref> { return this.required<Ref>("version", `${kind}:${id}`) }
}
