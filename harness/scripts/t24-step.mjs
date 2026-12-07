// Private acceptance-runner utility, not a public SDK or runtime timeout policy.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function runStep(name, args, { root, output, steps, timeoutMs = 120000 }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('Invalid T24 step deadline');
  const at = new Date().toISOString(), started = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd: root, env: { ...process.env, T24_OUTPUT: output }, encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true,
  });
  const entry = {
    name, command: [process.execPath, ...args], at, finishedAt: new Date().toISOString(),
    elapsedMs: Math.round(performance.now() - started), timeoutMs,
    exitCode: result.status, signal: result.signal,
    timedOut: result.error?.code === 'ETIMEDOUT',
    error: result.error ? { code: result.error.code ?? null, message: result.error.message } : null,
  };
  const log = join(output, `${name}.txt`);
  writeFileSync(log, (result.stdout ?? '') + (result.stderr ?? '') + '\n' + JSON.stringify(entry) + '\n');
  steps.push(entry);
  writeFileSync(join(output, 'steps.json'), JSON.stringify(steps, null, 2) + '\n');
  if (result.error || result.status !== 0) throw new Error(`${name} ${entry.timedOut ? `timed out after ${timeoutMs}ms` : 'failed'}; retained ${log}`);
  return entry;
}
