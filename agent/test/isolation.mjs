import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (/^(openai|@anthropic-ai\/sdk)(\/|$)/.test(specifier) || /examples\/agent\/(worker|strategies)\./.test(specifier)) throw new Error(`Caller imported node-only module: ${specifier}`);
  return nextResolve(specifier, context);
} });
