import { createHash, randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import type { Capacity, CapacityContext, Json, Ref, Reconciliation } from "../src/contracts.js"
import { check, copy } from "../src/json.js"

export const contentHash = (content: string): string => createHash("sha256").update(content).digest("hex")
export const RESOURCE_MARKER = ".harness-v1-resource"

function object(value: Json): Record<string, Json> {
  check(value !== null && !Array.isArray(value) && typeof value === "object", "EXPECTED_OBJECT")
  return value
}

/** Deterministic context mechanisms, deliberately independent of any LLM or retrieval provider. */
export function contextCapacities(): Capacity[] {
  const retrieve: Capacity = {
    ref: { id: "context.retrieve", version: "1" },
    validate(input) { const value = object(input); check(typeof value.query === "string" && Array.isArray(value.documents) && value.documents.every(item => typeof item === "string"), "INVALID_RETRIEVAL") },
    async execute(input) {
      const { query, documents } = input as { query: string; documents: string[] }
      const terms = query.toLowerCase().split(/\s+/u).filter(Boolean)
      return [...new Set(documents)].filter(document => terms.some(term => document.toLowerCase().includes(term)))
    },
    async reconcile() { return { kind: "retry" } },
  }
  const summarize: Capacity = {
    ref: { id: "context.summarize", version: "1" },
    validate(input) { const value = object(input); check(typeof value.text === "string" && Number.isSafeInteger(value.maxChars) && (value.maxChars as number) >= 0, "INVALID_SUMMARY") },
    async execute(input) { const { text, maxChars } = input as { text: string; maxChars: number }; return text.slice(0, maxChars) },
    async reconcile() { return { kind: "retry" } },
  }
  const assemble: Capacity = {
    ref: { id: "context.assemble", version: "1" },
    validate(input) { const value = object(input); check(Array.isArray(value.parts) && value.parts.every(item => typeof item === "string"), "INVALID_CONTEXT_PARTS") },
    async execute(input) { return [...new Set((input as { parts: string[] }).parts)].join("\n\n") },
    async reconcile() { return { kind: "retry" } },
  }
  return [retrieve, summarize, assemble]
}

export interface FileEdit { path: string; beforeHash: string; content: string }
export interface FileEditInput { root: string; resourceID: string; files: FileEdit[] }
export interface FileEditorOptions {
  ref?: Ref;
  /** Fault barrier runs AFTER the rename, before checkpoint persistence. */
  afterFile?: (index: number, context: CapacityContext) => Promise<void>;
  /** Recovery requires positive old-writer quiescence, e.g. a killed fixture process. */
  verifyQuiescent?: (context: CapacityContext) => boolean | Promise<boolean>;
}

/** Fixed-content edits, one resource namespace, optimistic content validation, no cross-file transaction. */
export function recoverableFileEditor(options: FileEditorOptions = {}): Capacity {
  const validate = (input: Json): void => {
    const value = object(input)
    check(typeof value.root === "string" && typeof value.resourceID === "string" && value.resourceID.length > 0 && Array.isArray(value.files), "INVALID_FILE_EDIT")
    check(value.files.length > 0, "EMPTY_FILE_EDIT")
    const names = new Set<string>()
    for (const item of value.files) {
      const file = object(item)
      check(typeof file.path === "string" && file.path.length > 0 && !path.isAbsolute(file.path), "INVALID_FILE_PATH")
      check(file.path !== RESOURCE_MARKER && typeof file.beforeHash === "string" && /^[a-f\d]{64}$/u.test(file.beforeHash) && typeof file.content === "string", "INVALID_FILE_EDIT")
      const normalized = path.normalize(file.path)
      const identity = process.platform === "win32" ? normalized.toLowerCase() : normalized
      check(identity !== RESOURCE_MARKER && !identity.includes(":"), "INVALID_FILE_PATH")
      check(!normalized.split(path.sep).includes("..") && !names.has(identity), "DUPLICATE_OR_ESCAPING_PATH")
      names.add(identity)
    }
  }
  const inspect = async (input: FileEditInput): Promise<{ targets: string[]; done: number[] }> => {
    const root = await fs.realpath(input.root)
    const marker = await fs.readFile(path.join(root, RESOURCE_MARKER), "utf8")
    check(marker === input.resourceID, "RESOURCE_ID_MISMATCH")
    const targets: string[] = []
    const done: number[] = []
    for (const [index, file] of input.files.entries()) {
      const candidate = path.resolve(root, file.path)
      const parent = await fs.realpath(path.dirname(candidate))
      const relative = path.relative(root, parent)
      check(relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), "RESOURCE_PATH_ESCAPE")
      const target = path.join(parent, path.basename(candidate))
      check(!(await fs.lstat(target)).isSymbolicLink(), "SYMLINK_EDIT_FORBIDDEN")
      const actual = contentHash(await fs.readFile(target, "utf8"))
      check(actual === file.beforeHash || actual === contentHash(file.content), "FILE_CONTENT_CONFLICT")
      if (actual === contentHash(file.content)) done.push(index)
      targets.push(target)
    }
    return { targets, done }
  }
  return {
    ref: options.ref ?? { id: "files.edit", version: "1" }, validate,
    async execute(value, context) {
      validate(value)
      const input = value as unknown as FileEditInput
      const { targets, done } = await inspect(input)
      const completed = new Set(done)
      for (const [index, file] of input.files.entries()) {
        context.signal.throwIfAborted()
        if (!completed.has(index)) {
          // Do not overwrite an unrelated edit discovered since the initial resource scan.
          check(contentHash(await fs.readFile(targets[index]!, "utf8")) === file.beforeHash, "FILE_CONTENT_CONFLICT")
          const temporary = `${targets[index]}.harness-${randomUUID()}.tmp`
          try {
            await fs.writeFile(temporary, file.content, { flag: "wx" })
            context.signal.throwIfAborted()
            await fs.rename(temporary, targets[index]!)
          } finally { await fs.rm(temporary, { force: true }) }
          completed.add(index)
          await options.afterFile?.(index, context)
        }
        await context.saveCheckpoint({ resourceID: input.resourceID, completed: [...completed].sort() })
        context.reportProgress({ file: file.path, completed: completed.size })
      }
      return { resourceID: input.resourceID, files: input.files.map(file => ({ path: file.path, hash: contentHash(file.content) })) }
    },
    async reconcile(value, context): Promise<Reconciliation> {
      validate(value)
      if (!await options.verifyQuiescent?.(context)) return { kind: "unresolved", reason: "OLD_FILE_WRITER_NOT_PROVEN_QUIESCENT" }
      const input = value as unknown as FileEditInput
      const { done } = await inspect(input)
      if (done.length === input.files.length) return { kind: "completed", output: { resourceID: input.resourceID, files: input.files.map(file => ({ path: file.path, hash: contentHash(file.content) })) } }
      return { kind: "retry" }
    },
  }
}

/** Deliberately has no reconciliation; a thrown/lost response leaves the effect unknown. */
export function opaqueCapacity(effect: (input: Json, context: CapacityContext) => Promise<Json>, ref: Ref = { id: "opaque.effect", version: "1" }): Capacity {
  return { ref, validate() {}, execute: effect }
}

export function httpEffectCapacity(baseURL: string, idempotent = true): Capacity {
  return {
    ref: { id: idempotent ? "http.idempotent" : "http.opaque", version: "1" },
    validate() {},
    async execute(input, context) {
      const response = await fetch(`${baseURL}/${idempotent ? "idempotent" : "opaque"}`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: context.signal,
        body: JSON.stringify(idempotent ? { key: context.actionID, payload: input } : { payload: input }),
      })
      check(response.ok, `EFFECT_HTTP_${response.status}`)
      return copy(await response.json())
    },
    ...(idempotent ? { async reconcile(_input: Json, context: CapacityContext): Promise<Reconciliation> {
      const response = await fetch(`${baseURL}/idempotent?key=${encodeURIComponent(context.actionID)}`, { signal: context.signal })
      if (response.status === 404) return { kind: "retry" } // Provider atomically deduplicates the same key even if the old request is in flight.
      check(response.ok, `EFFECT_HTTP_${response.status}`)
      return { kind: "completed", output: copy(await response.json()) }
    } } : {}),
  }
}
