import type { CapacityDefinition, DependencyBinding, HostPolicy, Json } from "@dreamweaver_ai/agent/harness";
import { text } from "./agent.js";

interface Receipt { id: string; actionID: string; version: string; input: string; output: string }
interface EffectClient {
  process(actionID: string, input: string, output: string, version: string, signal: AbortSignal): Promise<Receipt>;
  lookup(actionID: string, signal: AbortSignal): Promise<Receipt | null>;
  close(): void;
}

function receipt(value: unknown): Receipt {
  const r = value as Partial<Receipt> | null;
  if (!r || [r.id, r.actionID, r.version, r.input, r.output].some(v => typeof v !== "string")) throw new Error("Invalid provider receipt");
  return r as Receipt;
}

// Host configuration and credentials are captured here, never put in Action config.
export function effectBinding(endpoint: string, token: string): DependencyBinding<EffectClient> {
  return {
    create(context) {
      const controller = new AbortController();
      console.log(JSON.stringify({ event: "binding.create", actionID: context.actionID, attemptID: context.attemptID, phase: context.phase }));
      async function call(path: string, signal: AbortSignal, body?: Json) {
        const response = await fetch(`${endpoint}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.any([signal, controller.signal, AbortSignal.timeout(10_000)]),
        });
        if (!response.ok) throw new Error(`Effect service returned HTTP ${response.status}`);
        return response.json() as Promise<unknown>;
      }
      return {
        async process(actionID, input, output, version, signal) { return receipt(await call("/effects", signal, { actionID, input, output, version })); },
        async lookup(actionID, signal) {
          const value = await call(`/effects/${encodeURIComponent(actionID)}`, signal);
          return value === null ? null : receipt(value);
        },
        close() { controller.abort(); },
      };
    },
    dispose(deps) { deps.close(); console.log(JSON.stringify({ event: "binding.dispose" })); },
  };
}

export function textCapacity(version: "1" | "2"): CapacityDefinition<EffectClient> {
  // Two fixed implementations of the same contract: uppercase ASCII a–z.
  const processText = version === "1"
    ? (input: string) => input.replace(/[a-z]/g, character => character.toUpperCase())
    : (input: string) => Array.from(input, character => {
      const code = character.charCodeAt(0);
      return code >= 97 && code <= 122 ? String.fromCharCode(code - 32) : character;
    }).join("");
  return {
    ref: { id: "t21.process-text", version }, validateInput: text, validateOutput: text,
    async execute(input, context) {
      text(input);
      await context.saveCheckpoint({ providerKey: context.actionID });
      context.reportProgress({ stage: "processing" }); // Observation only; not a receipt.
      context.reportMetric({ name: "text.started", value: 1, unit: "call" });
      const r = await context.deps.process(context.actionID, input, processText(input), version, context.signal);
      if (r.actionID !== context.actionID || r.input !== input || r.version !== version) throw new Error("Provider receipt identity mismatch");
      return {
        payload: { kind: "succeeded", value: r.output }, evidence: { receiptID: r.id, providerKey: r.actionID },
        measurements: [{ name: "text.characters", value: input.length, unit: "character" }],
      };
    },
    async reconcile(input, context) {
      text(input);
      const r = await context.deps.lookup(context.actionID, context.signal);
      const measurements = [{ name: "provider.lookups", value: 1, unit: "query" }];
      // A missing receipt cannot exclude an old request taking effect later.
      if (!r) return { payload: { kind: "unresolved", reason: { code: "RECEIPT_NOT_VISIBLE", message: "Provider query cannot yet establish the effect", details: { providerKey: context.actionID } } }, evidence: null, measurements };
      if (r.actionID !== context.actionID || r.input !== input || r.version !== version) throw new Error("Provider receipt identity mismatch");
      return { payload: { kind: "settled", result: { kind: "succeeded", value: r.output } }, evidence: { receiptID: r.id, providerKey: r.actionID }, measurements };
    },
  };
}

export const textPolicy: HostPolicy = {
  ref: { id: "t21.text-policy", version: "1" },
  rewrite(request) {
    text(request.input);
    return { ...request, input: request.input.trim() };
  },
  authorize(request) {
    // Check the final rewritten request, including its fixed target.
    return request.kind === "capacity" && request.target.id === "t21.process-text"
      && ["1", "2"].includes(request.target.version)
      && typeof request.input === "string" && !request.input.startsWith("private:");
  },
};
