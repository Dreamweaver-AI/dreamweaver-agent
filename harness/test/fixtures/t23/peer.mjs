// Test control uses stdin/IPC, never a public Harness route. Init may contain
// credentials: do not journal requests, environment variables or raw headers.
import { createInterface } from "node:readline";
import { hostname } from "node:os";

export const identity = () => ({ hostname: hostname(), platform: process.platform,
  pid: process.pid, node: process.version, cwd: process.cwd() });
export const emit = (event, data = {}) => process.stdout.write(JSON.stringify({ event, at: Date.now(), ...data }) + "\n");
export async function peer(start) {
  emit("process-started", { ...identity(), script: process.argv[1] });
  const lines = createInterface({ input: process.stdin });
  let service;
  for await (const line of lines) {
    let request;
    try {
      request = JSON.parse(line);
      if (!Number.isSafeInteger(request.id) || typeof request.op !== "string") throw new Error("Invalid control request");
      let result;
      if (request.op === "init") {
        if (service) throw new Error("Already initialized");
        service = await start(request.args);
        result = { ...identity(), ...service.info };
      } else {
        if (!service) throw new Error("Initialize first");
        if (request.op === "close") {
          await service.close();
          emit("reply", { id: request.id, ok: true, result: { closed: true } });
          lines.close(); return;
        }
        const operation = service.operations[request.op];
        if (!operation) throw new Error(`Unknown control operation: ${request.op}`);
        result = await operation(request.args);
      }
      emit("reply", { id: request.id, ok: true, result });
    } catch (error) {
      emit("reply", { id: request?.id ?? null, ok: false,
        error: error.info ?? { code: "FIXTURE_ERROR", message: error.message } });
    }
  }
  await service?.close();
}
