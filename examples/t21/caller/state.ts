import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connectHarness, HarnessError, type ActionView, type CallOptions, type HarnessSession, type Json, type RunView, type SubmitRequest } from "@dreamweaver_ai/agent/harness";

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export function connectCaller() {
  return connectHarness({ endpoint: required("HARNESS_ENDPOINT"), tokenProvider: () => required("HARNESS_TOKEN") });
}

function journalFile(name: string): string {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("Invalid journal name");
  return join(required("T21_JOURNAL"), `${name}.json`);
}

// Recovery explicitly loads the original request without constructing a new one.
export function loadSaved<T>(session: HarnessSession, name: string): T | undefined {
  const file = journalFile(name);
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const identity = { endpoint: required("HARNESS_ENDPOINT"), ...session.binding };
    if (!isDeepStrictEqual(saved.identity, identity)) throw new Error("Journal belongs to another endpoint, domain or principal");
    return saved.request as T;
  }
}

export function assertSameRequest(name: string, saved: unknown, proposed: unknown): void {
  if (!isDeepStrictEqual(saved, proposed)) throw new Error(`Journal '${name}' contains a different request; recover the original or use a new name for a new task`);
}

// Store the complete request before its first send. No token is stored here.
export function remember<T>(session: HarnessSession, name: string, value: T): T {
  const saved = loadSaved<T>(session, name);
  if (saved !== undefined) { assertSameRequest(name, saved, value); return saved; }
  const file = journalFile(name);
  const identity = { endpoint: required("HARNESS_ENDPOINT"), ...session.binding };
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, JSON.stringify({ identity, request: value }, null, 2), { mode: 0o600 });
  renameSync(temporary, file);
  return value;
}

export function rememberCommand<T extends object>(session: HarnessSession, name: string, body: T): T & { requestKey: string } {
  const saved = loadSaved<{ requestKey: string }>(session, name);
  return remember(session, name, { ...body, requestKey: saved?.requestKey ?? randomUUID() });
}

export function request(session: HarnessSession, name: string, input: Json, config: Json = {}): SubmitRequest {
  return rememberCommand(session, name, { agent: { id: "t21.text-agent", version: "1" }, input, config });
}

export function saveRunID(session: HarnessSession, name: string, requestKey: string, runID: string) {
  return remember(session, `${name}-run`, { requestKey, runID });
}

export async function actions(session: HarnessSession, runID: string, options: CallOptions = {}): Promise<ActionView[]> {
  const result: ActionView[] = [];
  const deadline = Date.now() + (options.timeoutMs ?? 2000);
  let cursor: string | undefined;
  do {
    if (Date.now() >= deadline) throw new HarnessError({ code: "CALL_ABORTED", message: "Example Action query deadline reached", disposition: "rejected", details: { runID }, retryAfterMs: null });
    const page = await session.client.listActions({ runID, limit: 20, ...(cursor ? { cursor } : {}) }, { timeoutMs: Math.max(1, deadline - Date.now()), signal: options.signal });
    result.push(...page.items); cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return result;
}

export type Waiting = {
  state: "completed" | "blocked" | "timeout" | "aborted" | "uncertain";
  requestKey: string; runID: string; run: RunView | null; actions: ActionView[];
  error?: { code: string; disposition: string };
};

// Example helper, not an SDK promise. Stopping this wait never cancels the Run.
export async function waitForRun(session: HarnessSession, requestKey: string, runID: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Waiting> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("timeoutMs must be a positive integer");
  const deadline = Date.now() + timeoutMs;
  let interval = 100, run: RunView | null = null, items: ActionView[] = [];
  const result = (state: Waiting["state"]): Waiting => ({ state, requestKey, runID, run, actions: items });
  while (Date.now() < deadline) {
    if (options.signal?.aborted) return result("aborted");
    try {
      run = await session.client.getRun({ runID }, { timeoutMs: Math.max(1, Math.min(2000, deadline - Date.now())), signal: options.signal });
      if (run.lifecycle === "completed") return result("completed");
      if (run.blocked) return result("blocked");
      items = await actions(session, runID, { timeoutMs: Math.max(1, deadline - Date.now()), signal: options.signal });
      if (items.some(action => action.blocked)) return result("blocked");
    } catch (error) {
      if (options.signal?.aborted) return result("aborted");
      if (!(error instanceof HarnessError)) throw error;
      if (error.info.disposition !== "uncertain" && error.info.code !== "CALL_ABORTED") throw error;
      return { ...result(Date.now() >= deadline ? "timeout" : "uncertain"), error: { code: error.info.code, disposition: error.info.disposition } };
    }
    await delay(Math.max(1, Math.min(interval, deadline - Date.now())), undefined, { signal: options.signal }).catch(error => {
      if (!options.signal?.aborted) throw error;
    });
    interval = Math.min(800, interval * 2);
  }
  return result("timeout");
}
