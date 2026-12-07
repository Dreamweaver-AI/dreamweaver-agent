import { writeSync } from "node:fs";
import { FileResources, type ResourceBoundary } from "./external-effects.js";

const [directory, mode, content] = process.argv.slice(2) as [string, string, string];
function report(value: unknown): void { writeSync(1, `${JSON.stringify(value)}\n`); }
const resources = new FileResources(directory, {
  atBoundary(boundary: ResourceBoundary, record) {
    if (mode !== boundary) return;
    report({ phase: boundary, pid: process.pid, record });
    while (true) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
});
report({ phase: "ready", pid: process.pid });
process.once("message", () => {
  try {
    const record = resources.write("shared/resource", content);
    report({ phase: "done", pid: process.pid, record });
    process.disconnect();
  } catch (error) {
    report({ phase: "failed", pid: process.pid, message: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
    process.disconnect();
  }
});
