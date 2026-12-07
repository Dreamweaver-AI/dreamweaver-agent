// Foreground, trusted host launcher. No deployment entry is exported by the SDK.
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { startCoordinator } from '../../dist/harness/src/bootstrap.js';
import { StaticAuthentication } from '../../dist/harness/src/message/index.js';

let service;
try {
  if (process.argv.length !== 2 || !process.env.HARNESS_HOST_CONFIG || !isAbsolute(process.env.HARNESS_HOST_CONFIG)) throw new Error();
  const config = JSON.parse(readFileSync(process.env.HARNESS_HOST_CONFIG, 'utf8').replace(/^\uFEFF/, ''));
  if (!config || !isAbsolute(config.databasePath) || !Array.isArray(config.credentials) || !config.credentials.length
    || Object.keys(config).some(key => !['databasePath', 'host', 'port', 'credentials', 'limits', 'node', 'preparation', 'maxRunLimits', 'valueStore'].includes(key))) throw new Error();
  const entries = config.credentials.map(entry => {
    if (!entry || Object.keys(entry).some(key => !['tokenEnv', 'grant'].includes(key))
      || typeof entry.tokenEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(entry.tokenEnv) || !process.env[entry.tokenEnv]) throw new Error();
    return { token: process.env[entry.tokenEnv], grant: entry.grant };
  });
  const { credentials, ...options } = config;
  service = await startCoordinator({ ...options, authentication: new StaticAuthentication(entries) });
  process.stdout.write(JSON.stringify({ state: 'ready', endpoint: service.endpoint }) + '\n');
  let closing;
  const close = () => closing ??= service.close().then(() => { process.stdout.write('{"state":"closed"}\n'); process.stdin.pause(); })
    .catch(() => { process.stderr.write('Coordinator close failed; retain the database and inspect the host.\n'); process.exitCode = 1; process.stdin.pause(); });
  process.on('SIGINT', close); process.on('SIGTERM', close);
  // Type "inspect" in the foreground terminal; this contains only host recovery metadata.
  process.stdin.setEncoding('utf8');
  let input = '';
  process.stdin.on('data', chunk => {
    input = (input + chunk).slice(-1024);
    if (input.includes('\n')) {
      if (input.trim() === 'inspect') process.stdout.write(JSON.stringify(service.inspectRecovery()) + '\n');
      if (input.trim() === 'close') void close();
      input = '';
    }
  });
} catch {
  await service?.close();
  process.stderr.write('Coordinator startup failed; check host configuration, storage and restore quarantine (OPERATIONS.md).\n'); process.exitCode = 1;
}
