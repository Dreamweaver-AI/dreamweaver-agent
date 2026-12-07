// Deliberately independent of Harness types, records, and persistence code.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, readdirSync,
  openSync, readFileSync, renameSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type FixtureJson = null | boolean | number | string | FixtureJson[] | { [key: string]: FixtureJson };

function canonical(value: FixtureJson): string {
  const ancestors = new Set<object>();
  function normalize(item: FixtureJson): FixtureJson {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item === 0 ? 0 : item;
    if (typeof item !== "object" || ancestors.has(item)) throw new TypeError("invalid fixture JSON");
    ancestors.add(item);
    try {
      if (Array.isArray(item)) return item.map(normalize);
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
        throw new TypeError("invalid fixture JSON object");
      }
      const result: { [key: string]: FixtureJson } = Object.create(null);
      for (const key of Object.keys(item).sort()) result[key] = normalize(item[key]!);
      return result;
    } finally { ancestors.delete(item); }
  }
  return JSON.stringify(normalize(value));
}

export interface ReportedWriter { attemptID: string; epoch: number; pid: number }
export interface EffectReceipt {
  id: string; key: string; value: FixtureJson; createdAt: number;
  reportedWriter?: ReportedWriter | null; observedProviderPID?: number;
}
export interface EffectRequest {
  sequence: number; key: string; value: FixtureJson;
  /** Legacy column; use the explicitly named fields for attribution. */
  writerPID: number;
  reportedWriter: ReportedWriter | null;
  observedProviderPID: number | null;
}

function reportedWriter(value: unknown): ReportedWriter | null {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("writer object required");
  const writer = value as Record<string, unknown>;
  if (Object.keys(writer).length !== 3 || typeof writer.attemptID !== "string" || !writer.attemptID.trim()
    || !Number.isSafeInteger(writer.epoch) || Number(writer.epoch) < 0
    || !Number.isSafeInteger(writer.pid) || Number(writer.pid) <= 0) throw new TypeError("invalid reported writer");
  return { attemptID: writer.attemptID, epoch: Number(writer.epoch), pid: Number(writer.pid) };
}

export class EffectConflictError extends Error {}

/** A provider's own SQLite file, including every received request and actual effects. */
export class ExternalEffectStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS requests (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL, value TEXT NOT NULL, writer_pid INTEGER NOT NULL,
        reported_writer TEXT, observed_provider_pid INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS effects (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, receipt TEXT NOT NULL
      ) STRICT;
    `);
    // Historical fixture rows do not claim newly observed attribution metadata.
    const columns = this.db.prepare("PRAGMA table_info(requests)").all().map(row => row.name);
    if (!columns.includes("reported_writer")) this.db.exec("ALTER TABLE requests ADD COLUMN reported_writer TEXT");
    if (!columns.includes("observed_provider_pid")) this.db.exec("ALTER TABLE requests ADD COLUMN observed_provider_pid INTEGER");
  }

  apply(key: string, value: FixtureJson, writer?: ReportedWriter): EffectReceipt {
    if (typeof key !== "string" || key.length === 0) throw new TypeError("effect key required");
    const encoded = canonical(value);
    const claim = reportedWriter(writer);
    // A rejected or repeated call is still an independently received request.
    this.db.prepare("INSERT INTO requests(key,value,writer_pid,reported_writer,observed_provider_pid) VALUES(?,?,?,?,?)")
      .run(key, encoded, process.pid, claim ? JSON.stringify(claim) : null, process.pid);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare("SELECT value,receipt FROM effects WHERE key=?").get(key);
      if (previous) {
        if (previous.value !== encoded) throw new EffectConflictError("effect key reused with different content");
        this.db.exec("COMMIT");
        return JSON.parse(previous.receipt as string) as EffectReceipt;
      }
      const receipt: EffectReceipt = {
        id: randomUUID(), key, value: JSON.parse(encoded) as FixtureJson, createdAt: Date.now(),
        reportedWriter: claim, observedProviderPID: process.pid,
      };
      this.db.prepare("INSERT INTO effects(key,value,receipt) VALUES(?,?,?)").run(key, encoded, JSON.stringify(receipt));
      this.db.exec("COMMIT");
      return receipt;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  records(): { requests: EffectRequest[]; effects: EffectReceipt[] } {
    const requests = this.db.prepare("SELECT sequence,key,value,writer_pid,reported_writer,observed_provider_pid FROM requests ORDER BY sequence").all().map((row) => ({
      sequence: Number(row.sequence), key: row.key as string,
      value: JSON.parse(row.value as string) as FixtureJson, writerPID: Number(row.writer_pid),
      reportedWriter: row.reported_writer === null ? null : JSON.parse(row.reported_writer as string) as ReportedWriter,
      observedProviderPID: row.observed_provider_pid === null ? null : Number(row.observed_provider_pid),
    }));
    const effects = this.db.prepare("SELECT receipt FROM effects ORDER BY key").all().map((row) => JSON.parse(row.receipt as string) as EffectReceipt);
    return { requests, effects };
  }

  close(): void { this.db.close(); }
}

/** Loopback HTTP boundary; provider storage is supplied separately from Harness storage. */
export async function startEffectServer(store: ExternalEffectStore): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    try {
      if (request.method === "GET" && request.url === "/records") {
        response.end(JSON.stringify(store.records()));
        return;
      }
      if (request.method !== "POST" || request.url !== "/effects") {
        response.writeHead(404).end(JSON.stringify({ error: "not found" }));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 1024 * 1024) throw new TypeError("fixture request too large");
        chunks.push(Buffer.from(chunk));
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (body === null || typeof body !== "object" || Array.isArray(body)) throw new TypeError("object required");
      const record = body as Record<string, unknown>;
      if (typeof record.key !== "string" || !("value" in record) || Object.keys(record).some((key) => !["key", "value", "writer"].includes(key))) {
        throw new TypeError("expected key, value and optional writer");
      }
      const writer = reportedWriter(record.writer);
      const receipt = store.apply(record.key, record.value as FixtureJson, writer ?? undefined);
      response.end(JSON.stringify(receipt));
    } catch (error) {
      response.writeHead(error instanceof EffectConflictError ? 409 : 400).end(JSON.stringify({
        error: error instanceof Error ? error.message : "invalid request",
      }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeIdleConnections();
    }),
  };
}

export interface ResourceRecord {
  resourceID: string; version: number; content: string; writerPID: number; writeID: string;
}

interface ResourceIntent { record: ResourceRecord; before: ResourceRecord | null }
export type ResourceBoundary = "after-intent" | "after-effect-before-evidence";

function syncFile(path: string, content: string): void {
  const descriptor = openSync(path, "wx");
  try { writeFileSync(descriptor, content); fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function syncDirectory(directory: string): void {
  // Directory fsync is unavailable on Windows. These fixtures verify process kill,
  // not power loss; on platforms supporting it also flush directory entry changes.
  if (process.platform === "win32") return;
  const descriptor = openSync(directory, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

/**
 * Provider-owned evidence, independent of Harness. A SQLite write lock serializes
 * cooperating writers. Fsynced intent precedes rename; recovery verifies the real
 * resource before counting an applied effect. Intent alone never counts as a write.
 */
export class FileResources {
  constructor(private readonly directory: string, private readonly options: {
    atBoundary?: (boundary: ResourceBoundary, record: ResourceRecord) => void;
  } = {}) { mkdirSync(directory, { recursive: true }); }

  private path(resourceID: string): string {
    if (!resourceID) throw new TypeError("resource identity required");
    return join(this.directory, `${createHash("sha256").update(resourceID).digest("hex")}.json`);
  }

  private actual(resourceID: string): ResourceRecord | null {
    const path = this.path(resourceID);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as ResourceRecord;
  }

  private locked<T>(operation: (database: DatabaseSync) => T): T {
    const database = new DatabaseSync(join(this.directory, "resource-evidence.sqlite"));
    try {
      database.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS file_operations (
          write_id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, version INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('applied','not_applied')), record TEXT NOT NULL,
          UNIQUE(resource_id,version)
        ) STRICT;`);
      database.exec("BEGIN IMMEDIATE");
      try {
        // Recovered evidence must survive even if the next new write is killed.
        // Reacquire and rescan after committing recovery so a competing writer
        // cannot introduce an unexamined intent in the small lock handoff gap.
        while (this.recover(database) > 0) {
          database.exec("COMMIT");
          database.exec("BEGIN IMMEDIATE");
        }
        const result = operation(database);
        database.exec("COMMIT");
        return result;
      } catch (error) { if (database.isTransaction) database.exec("ROLLBACK"); throw error; }
    } finally { database.close(); }
  }

  private recover(database: DatabaseSync): number {
    let recovered = 0;
    for (const name of readdirSync(this.directory).filter(name => name.endsWith(".intent.json"))) {
      const intent = JSON.parse(readFileSync(join(this.directory, name), "utf8")) as ResourceIntent;
      const record = intent.record;
      if (database.prepare("SELECT 1 FROM file_operations WHERE write_id=?").get(record.writeID)) continue;
      const actual = this.actual(record.resourceID);
      const applied = canonical(actual as unknown as FixtureJson) === canonical(record as unknown as FixtureJson);
      const unchanged = canonical(actual as unknown as FixtureJson) === canonical(intent.before as unknown as FixtureJson);
      if (!applied && !unchanged) throw new Error("RESOURCE_EVIDENCE_CONFLICT: neither intended effect nor original resource matches");
      database.prepare("INSERT INTO file_operations VALUES(?,?,?,?,?)")
        .run(record.writeID, record.resourceID, record.version, applied ? "applied" : "not_applied", JSON.stringify(record));
      recovered++;
    }
    return recovered;
  }

  private verifiedActual(database: DatabaseSync, resourceID: string): ResourceRecord | null {
    const actual = this.actual(resourceID);
    if (actual) {
      const evidence = typeof actual.writeID === "string"
        ? database.prepare("SELECT state,record FROM file_operations WHERE write_id=?").get(actual.writeID) : null;
      if (!evidence || evidence.state !== "applied" || canonical(JSON.parse(String(evidence.record))) !== canonical(actual as unknown as FixtureJson)) {
        throw new Error("RESOURCE_EVIDENCE_CONFLICT: resource has no matching applied evidence");
      }
    }
    return actual;
  }

  read(resourceID: string): ResourceRecord | null {
    return this.locked(database => this.verifiedActual(database, resourceID));
  }

  write(resourceID: string, content: string, writerPID = process.pid): ResourceRecord {
    if (typeof content !== "string" || !Number.isSafeInteger(writerPID) || writerPID <= 0) throw new TypeError("invalid file write");
    return this.locked(database => {
      const target = this.path(resourceID);
      const before = this.verifiedActual(database, resourceID);
      const maximum = database.prepare("SELECT COALESCE(MAX(version),0) AS version FROM file_operations WHERE resource_id=?").get(resourceID)!;
      const record: ResourceRecord = { resourceID, version: Number(maximum.version) + 1, content, writerPID, writeID: randomUUID() };
      const intent = join(this.directory, `${record.writeID}.intent.json`);
      const intentTemporary = `${intent}.tmp`;
      syncFile(intentTemporary, JSON.stringify({ record, before } satisfies ResourceIntent));
      renameSync(intentTemporary, intent); syncDirectory(this.directory);
      this.options.atBoundary?.("after-intent", record);
      const temporary = `${target}.${record.writeID}.tmp`;
      syncFile(temporary, JSON.stringify(record));
      renameSync(temporary, target); syncDirectory(this.directory);
      this.options.atBoundary?.("after-effect-before-evidence", record);
      database.prepare("INSERT INTO file_operations VALUES(?,?,?,?,?)")
        .run(record.writeID, resourceID, record.version, "applied", JSON.stringify(record));
      return record;
    });
  }

  writes(): ResourceRecord[] {
    return this.locked(database => database.prepare("SELECT record FROM file_operations WHERE state='applied' ORDER BY resource_id,version")
      .all().map(row => JSON.parse(String(row.record)) as ResourceRecord));
  }
}
