import { DatabaseSync } from "node:sqlite"
import { canonical, copy } from "./json.js"

/** Only the coordinator owns this connection. Workers never open its database file. */
export class Persistence {
  private db: DatabaseSync
  private depth = 0
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;")
    this.db.exec("CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id))")
  }
  get<T>(kind: string, id: string): T | null {
    const row = this.db.prepare("SELECT data FROM records WHERE kind=? AND id=?").get(kind, id)
    return row ? JSON.parse(String(row.data)) as T : null
  }
  list<T>(kind: string): T[] {
    return this.db.prepare("SELECT data FROM records WHERE kind=? ORDER BY id").all(kind).map(row => JSON.parse(String(row.data)) as T)
  }
  put(kind: string, id: string, value: unknown): void {
    this.db.prepare("INSERT INTO records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data").run(kind, id, canonical(value))
  }
  transaction<T>(body: () => T): T {
    if (this.depth) return body()
    this.db.exec("BEGIN IMMEDIATE")
    this.depth++
    try {
      const result = body()
      if (result && typeof (result as { then?: unknown }).then === "function") throw new Error("ASYNC_TRANSACTION")
      const detached = result === undefined ? result : copy(result)
      this.db.exec("COMMIT")
      return detached
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    } finally { this.depth-- }
  }
  close(): void { this.db.close() }
}
