import { createHash } from "node:crypto"

/** Canonical JSON also rejects values which would silently change across the wire. */
export function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value)
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`
  }
  throw new Error("INVALID_JSON")
}
export function copy<T>(value: T): T { return JSON.parse(canonical(value)) as T }
export function digest(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex") }
export function check(condition: unknown, code: string): asserts condition { if (!condition) throw new Error(code) }
