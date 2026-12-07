import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { suspendSnapshot } from "../../../core/src/transitions.js"
import type { TransitionProposal } from "../../../core/src/confirmation.js"
import { Coordinator } from "../src/coordinator.js"
import type { ActionRequest, Decision, Ref, RunRecord } from "../src/contracts.js"

const agent: Ref = { id: "recover-agent", version: "1" }
const capacity: Ref = { id: "recover-capacity", version: "1" }
const request: ActionRequest = { key: "edit", kind: "capacity", target: capacity, input: { files: 3 } }
const dispatch: Decision = { kind: "dispatch", continuation: { entry: "finish", state: { accepted: true } }, actions: [request] }

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "harness-coordinator-recovery-"))
  let now = 100
  const path = join(directory, "state.sqlite")
  const options = { clock: () => now, config: { leaseMs: 10, registrationMs: 1000 } }
  let coordinator = new Coordinator(path, options)
  return {
    get coordinator() { return coordinator },
    advance(ms: number) { now += ms },
    restart() { coordinator.close(); coordinator = new Coordinator(path, options) },
    close() { coordinator.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

async function registered(coordinator: Coordinator): Promise<void> {
  await coordinator.register("old", [agent], [capacity])
  await coordinator.register("new", [agent], [capacity])
}

async function activeRun(coordinator: Coordinator): Promise<{ run: RunRecord; claim: NonNullable<Awaited<ReturnType<Coordinator["claimRun"]>>> }> {
  await coordinator.createRun(agent, null, "run-key")
  const claim = await coordinator.claimRun("old", [agent])
  assert.ok(claim)
  return { run: await coordinator.activateRun(claim.run.id, claim.lease), claim }
}

test("coordinator restart takes an expired active Run through confirmed suspension and a fresh Core token", async () => {
  const f = fixture()
  try {
    await registered(f.coordinator)
    const { run, claim } = await activeRun(f.coordinator)
    assert.equal(run.snapshot?.state, "started")
    assert.equal(await f.coordinator.claimRun("new", [agent]), null)
    f.advance(11)
    f.restart()
    const contenders = await Promise.all([f.coordinator.claimRun("old", [agent]), f.coordinator.claimRun("new", [agent])])
    assert.equal(contenders.filter(Boolean).length, 1)
    const winner = contenders.find(item => item !== null)!
    assert.equal(winner.lease.epoch, claim.lease.epoch + 1)
    const resumed = await f.coordinator.activateRun(run.id, winner.lease)
    assert.equal(resumed.snapshot?.state, "resumed")
    assert.notEqual(resumed.snapshot?.executionToken, run.snapshot?.executionToken)
    assert.deepEqual(resumed.continuation, run.continuation)
    const operations = f.coordinator.persistence.list<{ proposal: TransitionProposal; decision: string }>("operation")
    assert.equal(operations.filter(item => item.proposal.action === "suspend" && item.decision === "accepted").length, 1)
    await assert.rejects(f.coordinator.commitDecision(run.id, claim.lease, run.revision,
      { kind: "complete", outcome: { kind: "succeeded", value: "old-worker" } }), /STALE_LEASE/)
    const finished = await f.coordinator.commitDecision(run.id, winner.lease, resumed.revision,
      { kind: "complete", outcome: { kind: "succeeded", value: "new-worker" } })
    assert.equal(finished.result?.value, "new-worker")
  } finally { f.close() }
})

test("expired Action takeover retains identity/checkpoint and fences every old write", async () => {
  const f = fixture()
  try {
    await registered(f.coordinator)
    const { run, claim } = await activeRun(f.coordinator)
    await f.coordinator.commitDecision(run.id, claim.lease, run.revision, dispatch)
    const old = await f.coordinator.claimAction("old", [capacity])
    assert.ok(old)
    await f.coordinator.saveCheckpoint(old.action.id, old.attempt.lease, { completedFiles: ["a"] })
    assert.equal(await f.coordinator.claimAction("new", [capacity]), null)
    f.advance(11)
    const takeover = await f.coordinator.claimAction("new", [capacity])
    assert.ok(takeover)
    assert.equal(takeover.action.id, old.action.id)
    assert.notEqual(takeover.attempt.id, old.attempt.id)
    assert.equal(takeover.attempt.recovering, true)
    assert.equal(takeover.attempt.lease.epoch, old.attempt.lease.epoch + 1)
    assert.deepEqual(takeover.action.checkpoint, { completedFiles: ["a"] })
    await assert.rejects(f.coordinator.saveCheckpoint(old.action.id, old.attempt.lease, { completedFiles: ["wrong"] }), /STALE_LEASE/)
    await assert.rejects(f.coordinator.renew("action", old.action.id, old.attempt.lease), /STALE_LEASE/)
    await assert.rejects(f.coordinator.pauseAction(old.action.id, old.attempt.lease, "late pause"), /STALE_LEASE/)
    await assert.rejects(f.coordinator.settleAction(old.action.id, old.attempt.lease,
      { kind: "succeeded", value: "old-effect" }), /STALE_LEASE/)
    assert.equal((await f.coordinator.getAction(old.action.id)).outcome, null)
    await f.coordinator.settleAction(takeover.action.id, takeover.attempt.lease,
      { kind: "succeeded", value: "verified-result" })
    assert.equal((await f.coordinator.getAction(old.action.id)).outcome?.value, "verified-result")
    const results = (await f.coordinator.pending()).filter(item => item.message.type === "Result")
    assert.equal(results.length, 1)
    await f.coordinator.deliver(results[0]!.id)
    const resume = await f.coordinator.claimRun("new", [agent])
    assert.ok(resume)
    assert.equal(resume.facts.length, 1)
    assert.equal(resume.facts[0]!.outcome.value, "verified-result")
    const audits = f.coordinator.persistence.list<{ type: string; data: { outcome?: unknown } }>("audit")
    assert.ok(audits.some(item => item.type === "late-outcome"))
  } finally { f.close() }
})

test("dispatch failure rolls back continuation, actions, budget and wait atomically", async () => {
  const f = fixture()
  try {
    await registered(f.coordinator)
    const { run, claim } = await activeRun(f.coordinator)
    await assert.rejects(f.coordinator.commitDecision(run.id, claim.lease, run.revision,
      { ...dispatch, waitFor: ["nonexistent-action"] }), /CONFIRMATION_REJECTED|rejected|拒绝/)
    const after = await f.coordinator.getRun(run.id)
    assert.deepEqual(after.continuation, run.continuation)
    assert.deepEqual(after.snapshot, run.snapshot)
    assert.equal(after.wait, null)
    assert.equal(after.actionCount, 0)
    assert.deepEqual(await f.coordinator.listActions(run.id), [])
    assert.deepEqual(await f.coordinator.pending(), [])
  } finally { f.close() }
})

test("ownership takeover fences a prepared-but-unconfirmed old recovery operation", async () => {
  const f = fixture()
  try {
    await registered(f.coordinator)
    const { run, claim } = await activeRun(f.coordinator)
    assert.ok(run.snapshot && run.snapshot.executionToken)
    const proposal: TransitionProposal = { operationID: "prepared-before-crash", action: "suspend", before: run.snapshot,
      after: suspendSnapshot(run.snapshot, run.snapshot.executionToken) }
    // Fault cut: adapter prepare committed, then its process disappeared before confirm.
    f.coordinator.persistence.put("operation", proposal.operationID, { proposal, epoch: claim.lease.epoch, decision: "unknown" })
    f.advance(11)
    f.restart()
    const takeover = await f.coordinator.claimRun("new", [agent])
    assert.ok(takeover)
    const operation = f.coordinator.persistence.get<{ decision: string }>("operation", proposal.operationID)
    assert.equal(operation?.decision, "rejected")
    assert.equal((await f.coordinator.activateRun(run.id, takeover.lease)).snapshot?.state, "resumed")
  } finally { f.close() }
})

test("cancellation fences a prepared old recovery operation before finishing the Run", async () => {
  const f = fixture()
  try {
    await registered(f.coordinator)
    const { run, claim } = await activeRun(f.coordinator)
    assert.ok(run.snapshot && run.snapshot.executionToken)
    const proposal: TransitionProposal = { operationID: "prepared-before-cancel", action: "suspend", before: run.snapshot,
      after: suspendSnapshot(run.snapshot, run.snapshot.executionToken) }
    f.coordinator.persistence.put("operation", proposal.operationID, { proposal, epoch: claim.lease.epoch, decision: "unknown" })
    const cancelled = await f.coordinator.requestCancel(run.id)
    assert.equal(cancelled.result?.kind, "cancelled")
    assert.equal(cancelled.snapshot?.state, "completed")
    assert.equal(f.coordinator.persistence.get<{ decision: string }>("operation", proposal.operationID)?.decision, "rejected")
    await assert.rejects(f.coordinator.activateRun(run.id, claim.lease), /STALE_LEASE/)
  } finally { f.close() }
})

test("concurrent activation retries never expose a suspension as an active execution", async () => {
  const f = fixture()
  try {
    await registered(f.coordinator)
    const run = await f.coordinator.createRun(agent, null, "duplicate-activation")
    const claim = await f.coordinator.claimRun("old", [agent])
    assert.ok(claim)
    const responses = await Promise.allSettled([
      f.coordinator.activateRun(run.id, claim.lease),
      f.coordinator.activateRun(run.id, claim.lease),
    ])
    const accepted = responses.filter((response): response is PromiseFulfilledResult<RunRecord> => response.status === "fulfilled")
    assert.ok(accepted.length > 0)
    for (const response of accepted) assert.ok(response.value.snapshot?.state === "started" || response.value.snapshot?.state === "resumed",
      "a successful activation must return an active Core snapshot")
    // One ownership epoch has one activation; a duplicate RPC must not revoke its token.
    const tokens = new Set(accepted.map(response => response.value.snapshot?.executionToken))
    assert.equal(tokens.size, 1)
  } finally { f.close() }
})

test("an in-flight activation never grants a same-epoch lease to another owner", async () => {
  const f = fixture()
  try {
    await registered(f.coordinator)
    const run = await f.coordinator.createRun(agent, null, "forged-activation")
    const claim = await f.coordinator.claimRun("old", [agent])
    assert.ok(claim)
    const valid = f.coordinator.activateRun(run.id, claim.lease)
    const impostor = f.coordinator.activateRun(run.id, { ...claim.lease, owner: "new" })
    await assert.rejects(impostor, /STALE_LEASE/)
    assert.equal((await valid).snapshot?.state, "started")
  } finally { f.close() }
})
