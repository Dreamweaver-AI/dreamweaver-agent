import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { timingSafeEqual } from "node:crypto"
import type { AddressInfo } from "node:net"
import type { RuntimeAPI, Ref, Json, RunRecord, ActionRecord, RunClaim, ActionClaim, Lease, Decision, Outcome, Envelope } from "./contracts.js"

export class RpcError extends Error {
  constructor(readonly code: string, readonly status = 400, message = code) { super(message); this.name = "RpcError" }
}
type Validator = (value: unknown) => boolean
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const text: Validator = v => typeof v === "string" && v.length > 0 && v.length <= 4096
const integer: Validator = v => Number.isSafeInteger(v) && (v as number) >= 0
const exact = (v: unknown, required: Record<string, Validator>, optional: Record<string, Validator> = {}): boolean => object(v)
  && Object.entries(required).every(([k, test]) => Object.hasOwn(v, k) && test(v[k]))
  && Object.entries(v).every(([k, value]) => Object.hasOwn(required, k) || (Object.hasOwn(optional, k) && optional[k]!(value)))
const json: Validator = v => {
  const visit = (item: unknown, depth: number): boolean => depth <= 64 && (item === null || typeof item === "string" || typeof item === "boolean"
    || (typeof item === "number" && Number.isFinite(item)) || (Array.isArray(item) && item.every(x => visit(x, depth + 1)))
    || (object(item) && Object.values(item).every(x => visit(x, depth + 1))))
  return visit(v, 0)
}
const array = (test: Validator): Validator => v => Array.isArray(v) && v.length <= 4096 && v.every(test)
const oneOf = (...values: unknown[]): Validator => v => values.includes(v)
const ref: Validator = v => exact(v, { id: text, version: text })
const lease: Validator = v => exact(v, { owner: text, epoch: integer, expiresAt: integer })
const outcome: Validator = v => exact(v, { kind: oneOf("succeeded", "failed", "cancelled"), value: json }, { reason: text })
const action: Validator = v => exact(v, { key: text, kind: oneOf("capacity", "agent"), target: ref, input: json })
const decision: Validator = v => object(v) && (v.kind === "complete"
  ? exact(v, { kind: oneOf("complete"), outcome })
  : exact(v, { kind: oneOf("dispatch"), continuation: x => exact(x, { entry: text, state: json }), actions: array(action) }, { waitFor: array(text), timeoutMs: integer }))
const resolution: Validator = v => exact(v, { kind: oneOf("retry") }) || exact(v, { kind: oneOf("result"), outcome })
const schemas: Record<keyof RuntimeAPI, Validator[]> = {
  register: [text, array(ref), array(ref)], createRun: [ref, json, text], getRun: [text], getAction: [text], listActions: [],
  claimRun: [text, array(ref)], activateRun: [text, lease], commitDecision: [text, lease, integer, decision],
  claimAction: [text, array(ref)], renew: [oneOf("run", "action"), text, lease], saveCheckpoint: [text, lease, json],
  settleAction: [text, lease, outcome], pauseAction: [text, lease, text], pauseRun: [text, lease, text], retryRun: [text, integer, text], requestCancel: [text],
  resolveAction: [text, integer, resolution, text], pending: [], deliver: [text],
  adopt: [oneOf("agent", "capacity"), ref, text], resolveVersion: [oneOf("agent", "capacity"), text],
}

export async function readJson(request: IncomingMessage, maximumBytes = 1_048_576): Promise<unknown> {
  if (Number(request.headers["content-length"] ?? 0) > maximumBytes) { request.resume(); throw new RpcError("BODY_TOO_LARGE", 413) }
  const chunks: Buffer[] = []; let bytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > maximumBytes) throw new RpcError("BODY_TOO_LARGE", 413)
    chunks.push(buffer)
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!json(body)) throw new Error("depth")
    return body
  } catch { throw new RpcError("INVALID_JSON", 400) }
}
function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a); const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  response.end(JSON.stringify(body))
}
export interface ServerOptions {
  host?: string; port?: number; token: string; maximumBytes?: number;
  /** Optional worker-specific credentials bind owner/node fields to an authenticated identity. */
  workerTokens?: Record<string, string>
}
export async function startCoordinatorServer(api: RuntimeAPI, options: ServerOptions): Promise<{ url: string; close(): Promise<void> }> {
  if (!options.token) throw new RpcError("TOKEN_REQUIRED")
  if (options.maximumBytes !== undefined && (!Number.isSafeInteger(options.maximumBytes) || options.maximumBytes < 1)) throw new RpcError("INVALID_BODY_LIMIT")
  const workerSecrets = Object.values(options.workerTokens ?? {})
  if (workerSecrets.some(secret => !secret || secret === options.token) || new Set(workerSecrets).size !== workerSecrets.length) throw new RpcError("INVALID_WORKER_CREDENTIALS")
  const server = createServer({ maxHeaderSize: 16_384 }, async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/rpc") throw new RpcError("NOT_FOUND", 404)
      const bearer = request.headers.authorization?.replace(/^Bearer /, "") ?? ""
      let identity: string | null = null
      const administrator = sameSecret(bearer, options.token)
      if (!administrator) {
        identity = Object.entries(options.workerTokens ?? {}).find(([, secret]) => sameSecret(bearer, secret))?.[0] ?? null
        if (!identity) throw new RpcError("UNAUTHORIZED", 401)
      }
      if (!request.headers["content-type"]?.startsWith("application/json")) throw new RpcError("JSON_REQUIRED", 415)
      const body = await readJson(request, options.maximumBytes)
      if (!exact(body, { method: text, args: Array.isArray })) throw new RpcError("INVALID_REQUEST")
      const { method, args } = body as { method: string; args: unknown[] }
      if (!Object.hasOwn(schemas, method)) throw new RpcError("UNKNOWN_METHOD", 404)
      const shape = schemas[method as keyof RuntimeAPI]
      const valid = method === "listActions" ? (args.length === 0 || (args.length === 1 && text(args[0])))
        : args.length === shape.length && shape.every((test, index) => test(args[index]))
      if (!valid) throw new RpcError("INVALID_ARGUMENTS")
      if (identity) {
        if (["adopt", "resolveAction", "retryRun"].includes(method)) throw new RpcError("ADMIN_REQUIRED", 403)
        if (["register", "claimRun", "claimAction"].includes(method) && args[0] !== identity) throw new RpcError("OWNER_MISMATCH", 403)
        const leaseIndex = method === "renew" ? 2 : ["activateRun", "commitDecision", "saveCheckpoint", "settleAction", "pauseAction", "pauseRun"].includes(method) ? 1 : -1
        if (leaseIndex >= 0 && (args[leaseIndex] as Lease).owner !== identity) throw new RpcError("OWNER_MISMATCH", 403)
      }
      const result = await (api[method as keyof RuntimeAPI] as (...args: unknown[]) => Promise<unknown>).apply(api, args)
      sendJson(response, 200, { ok: true, result: result ?? null })
    } catch (error) {
      const declared = object(error) && typeof error.code === "string" ? error.code : error instanceof Error ? error.message.split(":", 1)[0]! : ""
      const code = /^[A-Z][A-Z0-9_]+$/.test(declared) ? declared : "INTERNAL_ERROR"
      sendJson(response, error instanceof RpcError ? error.status : code === "INTERNAL_ERROR" ? 500 : 409, { ok: false, error: { code } })
    }
  })
  server.requestTimeout = 15_000; server.headersTimeout = 10_000
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => { server.off("error", reject); resolve() }) })
  const address = server.address() as AddressInfo
  const hostname = address.address.includes(":") ? `[${address.address}]` : address.address
  return {
    url: `http://${hostname}:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => server.closeAllConnections(), 2000); timeout.unref()
      server.close(error => { clearTimeout(timeout); error ? reject(error) : resolve() }); server.closeIdleConnections()
    }),
  }
}

/** No automatic retries: an interrupted mutating RPC may already have committed. */
export class RpcClient implements RuntimeAPI {
  constructor(readonly url: string, private readonly token: string, private readonly options: { timeoutMs?: number } = {}) {}
  private async call<T>(method: keyof RuntimeAPI, args: unknown[]): Promise<T> {
    let response: Response
    try {
      response = await fetch(`${this.url.replace(/\/$/, "")}/rpc`, {
        method: "POST", headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify({ method, args }), signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      })
    } catch { throw new RpcError("TRANSPORT_UNCERTAIN", 0, "Coordinator response unavailable; query the durable record before retrying") }
    let body: unknown
    try { body = await response.json() } catch { throw new RpcError("TRANSPORT_UNCERTAIN", response.status) }
    if (!object(body)) throw new RpcError("INVALID_RESPONSE", response.status)
    if (body.ok !== true) {
      const error = body.error
      throw new RpcError(object(error) && typeof error.code === "string" ? error.code : "INVALID_RESPONSE", response.status)
    }
    return body.result as T
  }
  register(nodeID: string, agents: Ref[], capacities: Ref[]): Promise<void> { return this.call("register", [nodeID, agents, capacities]) }
  createRun(agent: Ref, input: Json, requestKey: string): Promise<RunRecord> { return this.call("createRun", [agent, input, requestKey]) }
  getRun(id: string): Promise<RunRecord> { return this.call("getRun", [id]) }
  getAction(id: string): Promise<ActionRecord> { return this.call("getAction", [id]) }
  listActions(runID?: string): Promise<ActionRecord[]> { return this.call("listActions", runID === undefined ? [] : [runID]) }
  claimRun(owner: string, agents: Ref[]): Promise<RunClaim | null> { return this.call("claimRun", [owner, agents]) }
  activateRun(id: string, lease: Lease): Promise<RunRecord> { return this.call("activateRun", [id, lease]) }
  commitDecision(id: string, lease: Lease, revision: number, next: Decision): Promise<RunRecord> { return this.call("commitDecision", [id, lease, revision, next]) }
  claimAction(owner: string, capacities: Ref[]): Promise<ActionClaim | null> { return this.call("claimAction", [owner, capacities]) }
  renew(kind: "run" | "action", id: string, lease: Lease): Promise<Lease> { return this.call("renew", [kind, id, lease]) }
  saveCheckpoint(id: string, lease: Lease, value: Json): Promise<void> { return this.call("saveCheckpoint", [id, lease, value]) }
  settleAction(id: string, lease: Lease, result: Outcome): Promise<void> { return this.call("settleAction", [id, lease, result]) }
  pauseAction(id: string, lease: Lease, reason: string): Promise<void> { return this.call("pauseAction", [id, lease, reason]) }
  pauseRun(id: string, lease: Lease, reason: string): Promise<void> { return this.call("pauseRun", [id, lease, reason]) }
  retryRun(id: string, revision: number, evidence: string): Promise<void> { return this.call("retryRun", [id, revision, evidence]) }
  requestCancel(runID: string): Promise<RunRecord> { return this.call("requestCancel", [runID]) }
  resolveAction(id: string, revision: number, result: { kind: "retry" } | { kind: "result"; outcome: Outcome }, evidence: string): Promise<void> { return this.call("resolveAction", [id, revision, result, evidence]) }
  pending(): Promise<Envelope[]> { return this.call("pending", []) }
  deliver(id: string): Promise<void> { return this.call("deliver", [id]) }
  adopt(kind: "agent" | "capacity", target: Ref, evidence: string): Promise<void> { return this.call("adopt", [kind, target, evidence]) }
  resolveVersion(kind: "agent" | "capacity", id: string): Promise<Ref> { return this.call("resolveVersion", [kind, id]) }
}
