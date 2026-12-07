import type { ActionClaim, AgentDriver, CapacityContext, Decision, Json, Lease, RuntimeAPI } from "./contracts.js"
import { refKey } from "./contracts.js"
import { CapacityHost, KnownCapacityFailure } from "./capacity-host.js"
import { check, copy } from "./json.js"

export interface EngineOptions {
  nodeID: string;
  heartbeatMs?: number;
  registrationMs?: number;
  onProgress?: (actionID: string, value: Json) => void;
  onError?: (error: unknown) => void;
}

/** A worker owns no authoritative state; the RuntimeAPI transaction is the commit boundary. */
export class Engine {
  private readonly agents = new Map<string, AgentDriver>()
  private readonly controllers = new Set<AbortController>()
  private stopped = false
  private lastRegistration = 0

  constructor(readonly runtime: RuntimeAPI, readonly host: CapacityHost, readonly options: EngineOptions) {}

  registerAgent(driver: AgentDriver): this {
    check(!this.agents.has(refKey(driver.ref)), "DUPLICATE_AGENT")
    this.agents.set(refKey(driver.ref), driver)
    return this
  }

  async register(): Promise<void> {
    await this.runtime.register(this.options.nodeID, [...this.agents.values()].map(agent => agent.ref), this.host.refs())
    this.lastRegistration = Date.now()
  }

  stop(): void { this.stopped = true; for (const controller of this.controllers) controller.abort(new Error("ENGINE_STOPPED")) }

  async pump(): Promise<number> {
    const envelopes = await this.runtime.pending()
    for (const envelope of envelopes) await this.runtime.deliver(envelope.id)
    return envelopes.length
  }

  async tick(): Promise<boolean> {
    if (this.stopped) return false
    if (Date.now() - this.lastRegistration >= (this.options.registrationMs ?? 20_000)) await this.register()
    let progress = (await this.pump()) > 0
    progress = await this.runOne() || progress
    progress = await this.executeOne() || progress
    return progress
  }

  private heartbeat(kind: "run" | "action", id: string, initial: Lease, controller: AbortController): { lease(): Lease; close(): Promise<void> } {
    let lease = initial
    let closed = false
    let inFlight: Promise<void> = Promise.resolve()
    const timer = setInterval(() => {
      if (closed) return
      inFlight = inFlight.then(async () => {
        if (closed) return
        lease = await this.runtime.renew(kind, id, lease)
        if (kind === "action" && (await this.runtime.getAction(id)).cancelRequested) controller.abort(new Error("CANCEL_REQUESTED"))
      }).catch(error => { controller.abort(error); this.options.onError?.(error) })
    }, this.options.heartbeatMs ?? 5_000)
    timer.unref()
    return { lease: () => lease, close: async () => { closed = true; clearInterval(timer); await inFlight } }
  }

  async runOne(): Promise<boolean> {
    if (this.stopped) return false
    const claim = await this.runtime.claimRun(this.options.nodeID, [...this.agents.values()].map(agent => agent.ref))
    if (!claim) return false
    const controller = new AbortController()
    this.controllers.add(controller)
    const heartbeat = this.heartbeat("run", claim.run.id, claim.lease, controller)
    try {
      if (claim.run.cancelRequested) { await this.runtime.requestCancel(claim.run.id); return true }
      const run = await this.runtime.activateRun(claim.run.id, heartbeat.lease())
      const driver = this.agents.get(refKey(run.agent))
      check(driver, "AGENT_VERSION_UNAVAILABLE")
      const raw = await driver.advance(copy(run), copy(claim.facts), claim.timedOut)
      let decision: Decision = copy(raw)
      if (decision.kind === "dispatch") decision = { ...decision, actions: await Promise.all(decision.actions.map(action => this.host.prepare(action))) }
      controller.signal.throwIfAborted()
      await this.runtime.commitDecision(run.id, heartbeat.lease(), run.revision, decision)
    } catch (error) {
      this.options.onError?.(error)
      // A driver / boundary failure must not invent a terminal outcome or consume facts.
      try { await this.runtime.pauseRun(claim.run.id, heartbeat.lease(), error instanceof Error ? error.message : String(error)) }
      catch (commitError) { this.options.onError?.(commitError) }
    } finally { await heartbeat.close(); this.controllers.delete(controller) }
    return true
  }

  async executeOne(): Promise<boolean> {
    if (this.stopped) return false
    const claim = await this.runtime.claimAction(this.options.nodeID, this.host.refs())
    if (!claim) return false
    await this.executeClaim(claim)
    return true
  }

  private async executeClaim(claim: ActionClaim): Promise<void> {
    const { action, attempt } = claim
    const controller = new AbortController()
    this.controllers.add(controller)
    const heartbeat = this.heartbeat("action", action.id, attempt.lease, controller)
    const context: CapacityContext = {
      actionID: action.id, attemptID: attempt.id, checkpoint: copy(action.checkpoint), signal: controller.signal,
      saveCheckpoint: async value => {
        controller.signal.throwIfAborted()
        await this.runtime.saveCheckpoint(action.id, heartbeat.lease(), copy(value))
        context.checkpoint = copy(value)
      },
      reportProgress: value => { try { this.options.onProgress?.(action.id, copy(value)) } catch (error) { this.options.onError?.(error) } },
    }
    try {
      if (action.cancelRequested) controller.abort(new Error("CANCEL_REQUESTED"))
      const prepared = await this.host.validatePrepared(action.request)
      controller.signal.throwIfAborted()
      const capacity = this.host.resolve(prepared.target)
      let output: Json
      if (attempt.recovering) {
        if (!capacity.reconcile) throw new Error("EXTERNAL_OUTCOME_UNKNOWN: capacity has no reconciliation contract")
        controller.signal.throwIfAborted()
        const reconciliation = await capacity.reconcile(copy(prepared.input), context)
        if (reconciliation.kind === "unresolved") throw new Error(reconciliation.reason)
        if (reconciliation.kind === "completed") output = reconciliation.output
        else {
          // Reconciliation may have awaited a provider while ownership was lost.
          // A known observation may still be recorded late, but a new effect must not start.
          controller.signal.throwIfAborted()
          output = await capacity.execute(copy(prepared.input), context)
        }
      } else {
        controller.signal.throwIfAborted()
        output = await capacity.execute(copy(prepared.input), context)
      }
      // First establish a persistable observation. Schema rejection is a known returned
      // execution with a failed postcondition, not an unknown external outcome.
      const observed = copy(output)
      let validated: Json
      try { validated = this.host.validateOutput(capacity, observed) }
      catch (error) {
        await this.runtime.settleAction(action.id, heartbeat.lease(), {
          kind: "failed", value: { observedOutput: observed },
          reason: `OUTPUT_VALIDATION_FAILED: ${error instanceof Error ? error.message : String(error)}`,
        })
        return
      }
      // Record an actual late result even after cancellation or fencing. Coordinator decides its authority.
      await this.runtime.settleAction(action.id, heartbeat.lease(), { kind: "succeeded", value: validated })
    } catch (error) {
      try {
        if (error instanceof KnownCapacityFailure) await this.runtime.settleAction(action.id, heartbeat.lease(), { kind: "failed", value: error.value, reason: error.message })
        else await this.runtime.pauseAction(action.id, heartbeat.lease(), error instanceof Error ? error.message : String(error))
      } catch (commitError) { this.options.onError?.(commitError) }
      this.options.onError?.(error)
    } finally { await heartbeat.close(); this.controllers.delete(controller) }
  }
}
