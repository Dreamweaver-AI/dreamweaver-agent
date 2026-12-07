import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ActionClaim, ActionRequest, Capacity, CapacityContext, Json, Outcome, RuntimeAPI } from "../src/contracts.js"
import { CapacityError, CapacityHost, KnownCapacityFailure } from "../src/capacity-host.js"
import { Engine } from "../src/engine.js"
import { contentHash, contextCapacities, recoverableFileEditor, RESOURCE_MARKER } from "../fixtures/capacities.js"

const request = (version = "1"): ActionRequest => ({ key: "step", kind: "capacity", target: { id: "tool", version }, input: { path: "allowed" } })
function tool(version = "1"): Capacity {
  return { ref: { id: "tool", version }, validate() {}, async execute(input) { return input } }
}
function context(): CapacityContext {
  return { actionID: "a", attemptID: "t", checkpoint: null, signal: new AbortController().signal, async saveCheckpoint(value) { this.checkpoint = value }, reportProgress() {} }
}

test("input rewriting completes before final authorization and rejects the rewritten target", async () => {
  let authorized = ""
  const host = new CapacityHost({
    rewrite: [async value => ({ ...value, input: { path: "restricted" } })],
    authorize(value) { authorized = (value.input as { path: string }).path; assert.equal(authorized, "allowed", "DENIED") },
  }).register(tool())
  await assert.rejects(host.prepare(request()), /DENIED/)
  assert.equal(authorized, "restricted")
})

test("prepared request is a detached immutable snapshot, including nested input", async () => {
  const original = request()
  const host = new CapacityHost({ authorize(value) { assert.ok(Object.isFrozen(value)); assert.ok(Object.isFrozen(value.input)) } }).register(tool())
  const result = await host.prepare(original)
  ;(original.input as { path: string }).path = "changed later"
  original.target.version = "2"
  assert.equal((result.input as { path: string }).path, "allowed")
  assert.equal(result.target.version, "1")
})

test("pinned version is resolved exactly and missing old versions never fall back", async () => {
  const host = new CapacityHost().register(tool("1")).register(tool("2"))
  assert.equal((await host.prepare(request("1"))).target.version, "1")
  assert.throws(() => host.resolve({ id: "tool", version: "3" }), (error: unknown) => error instanceof CapacityError && error.code === "CAPACITY_VERSION_UNAVAILABLE")
  assert.throws(() => host.register(tool("2")), /DUPLICATE_CAPACITY/)
})

test("version identities cannot collide through separator characters", () => {
  const first = { ...tool(), ref: { id: "a@b", version: "c" } }
  const second = { ...tool(), ref: { id: "a", version: "b@c" } }
  const host = new CapacityHost().register(first).register(second)
  assert.equal(host.resolve(first.ref).ref.id, "a@b")
  assert.equal(host.resolve(second.ref).ref.id, "a")
})

test("final version and schema are validated after hooks; stable action key cannot be rewritten", async () => {
  const versioned = tool("2")
  versioned.validate = value => assert.equal(typeof (value as { count: Json }).count, "number", "BAD_SCHEMA")
  const host = new CapacityHost({ rewrite: [value => ({ ...value, target: versioned.ref })] }).register(versioned)
  await assert.rejects(host.prepare(request()), /BAD_SCHEMA/)
  const badKey = new CapacityHost({ rewrite: [value => ({ ...value, key: "different" })] }).register(tool())
  await assert.rejects(badKey.prepare(request()), /HOOK_CHANGED_ACTION_KEY/)
})

test("output validation enforces the pinned output schema and rejects non-JSON", () => {
  const capacity = tool()
  capacity.validateOutput = value => assert.equal(typeof value, "string", "INVALID_OUTPUT")
  const host = new CapacityHost().register(capacity)
  assert.equal(host.validateOutput(host.resolve(capacity.ref), "valid"), "valid")
  assert.throws(() => host.validateOutput(host.resolve(capacity.ref), 3), /INVALID_OUTPUT/)
  assert.throws(() => host.validateOutput(host.resolve(capacity.ref), Number.NaN), /INVALID_JSON/)
})

test("execution-node revalidation checks admitted input without rerunning rewrite hooks", async () => {
  let rewrites = 0, authorizations = 0
  const host = new CapacityHost({ rewrite: [value => { rewrites++; return value }], authorize() { authorizations++ } }).register(tool())
  const prepared = await host.prepare(request())
  await host.validatePrepared(prepared)
  assert.equal(rewrites, 1)
  assert.equal(authorizations, 2)
})

test("context mechanisms retrieve, truncate and assemble without hidden model I/O", async () => {
  const host = new CapacityHost()
  for (const capacity of contextCapacities()) host.register(capacity)
  const invoke = async (id: string, input: Json) => {
    const prepared = await host.prepare({ key: id, kind: "capacity", target: { id, version: "1" }, input })
    return host.resolve(prepared.target).execute(prepared.input, context())
  }
  assert.deepEqual(await invoke("context.retrieve", { query: "protocol", documents: ["agent protocol", "unrelated", "agent protocol"] }), ["agent protocol"])
  assert.equal(await invoke("context.summarize", { text: "abcdef", maxChars: 3 }), "abc")
  assert.equal(await invoke("context.assemble", { parts: ["a", "b", "a"] }), "a\n\nb")
})

test("file editor recovers first-file effect even when its checkpoint was never committed", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "harness-v1-files-"))
  try {
    await writeFile(path.join(root, RESOURCE_MARKER), "resource-1")
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(path.join(root, name), "before")
    const input = { root, resourceID: "resource-1", files: ["a.txt", "b.txt", "c.txt"].map(name => ({ path: name, beforeHash: contentHash("before"), content: `after-${name}` })) }
    const first = recoverableFileEditor({ async afterFile(index) { if (index === 0) throw new Error("SIMULATED_PROCESS_LOSS") } })
    const state = context()
    await assert.rejects(first.execute(input, state), /SIMULATED_PROCESS_LOSS/)
    assert.equal(state.checkpoint, null)
    assert.equal(await readFile(path.join(root, "a.txt"), "utf8"), "after-a.txt")
    assert.equal(await readFile(path.join(root, "b.txt"), "utf8"), "before")
    const safe = recoverableFileEditor({ verifyQuiescent: async () => true })
    assert.deepEqual(await safe.reconcile!(input, state), { kind: "retry" })
    await safe.execute(input, state)
    for (const name of ["a.txt", "b.txt", "c.txt"]) assert.equal(await readFile(path.join(root, name), "utf8"), `after-${name}`)
    assert.equal((await safe.reconcile!(input, state)).kind, "completed")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("file recovery refuses unproven old-writer quiescence, wrong resources and unrelated edits", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "harness-v1-conflict-"))
  try {
    await writeFile(path.join(root, RESOURCE_MARKER), "resource-2")
    await writeFile(path.join(root, "file"), "someone else's edit")
    const input = { root, resourceID: "resource-2", files: [{ path: "file", beforeHash: contentHash("before"), content: "after" }] }
    const capacity = recoverableFileEditor({ verifyQuiescent: () => true })
    await assert.rejects(capacity.execute(input, context()), /FILE_CONTENT_CONFLICT/)
    assert.equal(await readFile(path.join(root, "file"), "utf8"), "someone else's edit")
    assert.equal((await recoverableFileEditor().reconcile!(input, context())).kind, "unresolved")
    await assert.rejects(capacity.execute({ ...input, resourceID: "other-host-resource" }, context()), /RESOURCE_ID_MISMATCH/)
    assert.throws(() => capacity.validate({ ...input, files: [{ ...input.files[0]!, path: `./${RESOURCE_MARKER}` }] }), /INVALID_FILE_PATH/)
    assert.throws(() => capacity.validate({ ...input, files: [{ ...input.files[0]!, path: "../outside" }] }), /DUPLICATE_OR_ESCAPING_PATH/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

function executionRuntime(capacity: Capacity, recovering = false): { runtime: RuntimeAPI; outcomes: Outcome[]; paused: string[]; checkpoints: Json[]; claim: ActionClaim } {
  const lease = { owner: "node", epoch: 1, expiresAt: Date.now() + 30_000 }
  const claim: ActionClaim = {
    action: { id: "action", runID: "run", request: { ...request(), target: capacity.ref }, revision: 1, epoch: 1, status: "running", lease, attempt: { id: "attempt", lease, recovering }, checkpoint: null, outcome: null, recoveryReason: null, cancelRequested: false, remoteRunID: null },
    attempt: { id: "attempt", lease, recovering },
  }
  const outcomes: Outcome[] = [], paused: string[] = [], checkpoints: Json[] = []
  let available = true
  const runtime = {
    async claimAction() { if (!available) return null; available = false; return claim },
    async settleAction(_id: string, _lease: unknown, outcome: Outcome) { outcomes.push(outcome) },
    async pauseAction(_id: string, _lease: unknown, reason: string) { paused.push(reason) },
    async saveCheckpoint(_id: string, _lease: unknown, value: Json) { checkpoints.push(value) },
    async getAction() { return claim.action }, async renew() { return lease },
  } as unknown as RuntimeAPI
  return { runtime, outcomes, paused, checkpoints, claim }
}

test("unknown tool exceptions pause rather than inventing a failed or safely-retriable outcome", async () => {
  let effects = 0
  const capacity = tool()
  capacity.execute = async () => { effects++; throw new Error("RESPONSE_LOST_AFTER_EFFECT") }
  const fixture = executionRuntime(capacity)
  await new Engine(fixture.runtime, new CapacityHost().register(capacity), { nodeID: "node" }).executeOne()
  assert.equal(effects, 1)
  assert.equal(fixture.outcomes.length, 0)
  assert.deepEqual(fixture.paused, ["RESPONSE_LOST_AFTER_EFFECT"])
})

test("only explicit known failure may settle as failed", async () => {
  const capacity = tool()
  capacity.execute = async () => { throw new KnownCapacityFailure("VALIDATED_NO_EFFECT", { field: "bad" }) }
  const fixture = executionRuntime(capacity)
  await new Engine(fixture.runtime, new CapacityHost().register(capacity), { nodeID: "node" }).executeOne()
  assert.deepEqual(fixture.outcomes, [{ kind: "failed", value: { field: "bad" }, reason: "VALIDATED_NO_EFFECT" }])
  assert.equal(fixture.paused.length, 0)
})

test("recovering opaque capacity is paused without executing again", async () => {
  let effects = 0
  const capacity = tool()
  capacity.execute = async () => { effects++; return "done" }
  const fixture = executionRuntime(capacity, true)
  await new Engine(fixture.runtime, new CapacityHost().register(capacity), { nodeID: "node" }).executeOne()
  assert.equal(effects, 0)
  assert.match(fixture.paused[0]!, /EXTERNAL_OUTCOME_UNKNOWN/)
})

test("reconciliation reuses confirmed results, without replaying the effect", async () => {
  const capacity = tool()
  capacity.execute = async () => assert.fail("must not replay")
  capacity.reconcile = async () => ({ kind: "completed", output: "existing result" })
  const fixture = executionRuntime(capacity, true)
  await new Engine(fixture.runtime, new CapacityHost().register(capacity), { nodeID: "node" }).executeOne()
  assert.deepEqual(fixture.outcomes, [{ kind: "succeeded", value: "existing result" }])
})

test("lease loss aborts cooperative execution and cannot be called a confirmed cancellation", async () => {
  const capacity = tool()
  capacity.execute = async (_input, ctx) => new Promise((_resolve, reject) => {
    ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })
  })
  const fixture = executionRuntime(capacity)
  fixture.runtime.renew = async () => { throw new Error("STALE_LEASE") }
  // Keep the process alive while the worker's unref'd heartbeat timer is under test.
  const keepAlive = setInterval(() => {}, 100)
  try { await new Engine(fixture.runtime, new CapacityHost().register(capacity), { nodeID: "node", heartbeatMs: 2 }).executeOne() }
  finally { clearInterval(keepAlive) }
  assert.equal(fixture.outcomes.length, 0)
  assert.deepEqual(fixture.paused, ["STALE_LEASE"])
})
