import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, isAbsolute } from "node:path"
import type { TestContext } from "node:test"
import { Coordinator } from "../src/coordinator.js"
import type { Config } from "../src/contracts.js"

export function temporary(t: TestContext, beforeRemove: () => void = () => {}): string {
  const directory = mkdtempSync(join(tmpdir(), "harness-v1-"))
  t.after(() => {
    beforeRemove()
    const inside = relative(tmpdir(), directory)
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error("UNSAFE_TEST_CLEANUP")
    rmSync(directory, { recursive: true, force: true })
  })
  return directory
}
export function coordinator(t: TestContext, options: { clock?: () => number; config?: Partial<Config> } = {}): Coordinator {
  let instance: Coordinator
  const directory = temporary(t, () => instance?.close())
  instance = new Coordinator(join(directory, "authority.sqlite"), options)
  return instance
}
export async function drain(work: () => Promise<boolean>, limit = 50): Promise<void> {
  for (let index = 0; index < limit; index++) if (!await work()) return
  throw new Error("DRAIN_BUDGET_EXHAUSTED")
}
