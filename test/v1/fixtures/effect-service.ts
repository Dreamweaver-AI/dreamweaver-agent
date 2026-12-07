import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { DatabaseSync } from "node:sqlite"
import { digest } from "../src/json.js"
import { readJson, RpcError, sendJson } from "../src/network.js"
import type { Json } from "../src/contracts.js"

export interface EffectReceipt { effectID: number; output: Json }
export interface EffectServiceOptions {
  host?: string; port?: number;
  /** Runs after the durable effect, before any response; useful as a crash gate. */
  afterCommit?: (receipt: EffectReceipt) => void | Promise<void>
}
/** Independent provider DB: effect counts are evidence outside Harness records. */
export async function startEffectService(databasePath: string, options: EffectServiceOptions = {}) {
  const database = new DatabaseSync(databasePath)
  database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS effects (id INTEGER PRIMARY KEY AUTOINCREMENT, mode TEXT NOT NULL, request_key TEXT, fingerprint TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS effects_keys ON effects(request_key) WHERE mode = 'idempotent';
    CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
    INSERT OR IGNORE INTO counters VALUES ('requests', 0);`)
  const counts = () => ({
    requests: Number((database.prepare("SELECT value FROM counters WHERE name = 'requests'").get() as { value: number }).value),
    effects: Number((database.prepare("SELECT count(*) AS n FROM effects").get() as { n: number }).n),
  })
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://fixture.invalid")
      if (request.method === "GET" && url.pathname === "/effects") { sendJson(response, 200, counts()); return }
      if (request.method === "GET" && url.pathname === "/idempotent") {
        const found = database.prepare("SELECT id, payload FROM effects WHERE mode = 'idempotent' AND request_key = ?").get(url.searchParams.get("key") ?? "") as { id: number; payload: string } | undefined
        sendJson(response, found ? 200 : 404, found ? { effectID: Number(found.id), output: JSON.parse(found.payload) } : { error: "NOT_FOUND" }); return
      }
      if (request.method !== "POST" || !["/idempotent", "/opaque"].includes(url.pathname)) throw new RpcError("NOT_FOUND", 404)
      const body = await readJson(request)
      if (!body || typeof body !== "object" || Array.isArray(body) || !("payload" in body)) throw new RpcError("INVALID_INPUT")
      const input = body as { key?: unknown; payload: Json }
      const idempotent = url.pathname === "/idempotent"
      if (idempotent && (typeof input.key !== "string" || !input.key)) throw new RpcError("KEY_REQUIRED")
      const fingerprint = digest(input.payload)
      let receipt: EffectReceipt
      database.exec("BEGIN IMMEDIATE")
      try {
        database.prepare("UPDATE counters SET value = value + 1 WHERE name = 'requests'").run()
        const existing = idempotent ? database.prepare("SELECT id, fingerprint, payload FROM effects WHERE mode = 'idempotent' AND request_key = ?").get(input.key as string) as { id: number; fingerprint: string; payload: string } | undefined : undefined
        if (existing && existing.fingerprint !== fingerprint) {
          // Count a conflicting provider request, while preserving the original effect.
          database.exec("COMMIT"); throw new RpcError("IDEMPOTENCY_CONFLICT", 409)
        }
        if (existing) receipt = { effectID: Number(existing.id), output: JSON.parse(existing.payload) as Json }
        else {
          const row = database.prepare("INSERT INTO effects(mode, request_key, fingerprint, payload) VALUES (?, ?, ?, ?)").run(idempotent ? "idempotent" : "opaque", idempotent ? input.key as string : null, fingerprint, JSON.stringify(input.payload))
          receipt = { effectID: Number(row.lastInsertRowid), output: input.payload }
        }
        database.exec("COMMIT")
      } catch (error) {
        if (database.isTransaction) database.exec("ROLLBACK")
        throw error
      }
      await options.afterCommit?.(receipt)
      if (request.headers["x-fixture-drop-response"] === "1") { response.destroy(); return }
      sendJson(response, 200, receipt)
    } catch (error) { if (!response.destroyed) sendJson(response, error instanceof RpcError ? error.status : 500, { error: error instanceof Error ? error.message : "UNKNOWN_ERROR" }) }
  })
  server.requestTimeout = 15_000
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => { server.off("error", reject); resolve() }) })
  const address = server.address() as AddressInfo
  const hostname = address.address.includes(":") ? `[${address.address}]` : address.address
  return {
    url: `http://${hostname}:${address.port}`, counts,
    close: () => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => server.closeAllConnections(), 2000); timer.unref()
      server.close(error => { clearTimeout(timer); database.close(); error ? reject(error) : resolve() }); server.closeIdleConnections()
    }),
  }
}
