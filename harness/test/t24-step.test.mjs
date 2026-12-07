import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runStep } from '../scripts/t24-step.mjs';

test('T24 step preserves successful output and diagnoses a terminated hanging child', { timeout: 10000 }, () => {
  const root = resolve('.'), artifacts = join(root, '.artifacts');
  mkdirSync(artifacts, { recursive: true });
  const output = mkdtempSync(join(artifacts, 't24-step-')), steps = [];
  const success = runStep('success', ['-e', 'process.stdout.write("done")'], { root, output, steps, timeoutMs: 3000 });
  assert.equal(success.exitCode, 0); assert.equal(success.timedOut, false); assert.equal(success.error, null);
  assert.match(readFileSync(join(output, 'success.txt'), 'utf8'), /done/);
  assert.throws(() => runStep('hang', ['-e', 'process.stdout.write("entered"); setInterval(() => {}, 1000)'],
    { root, output, steps, timeoutMs: 1000 }), /timed out after 1000ms/);
  const saved = JSON.parse(readFileSync(join(output, 'steps.json'), 'utf8'));
  assert.equal(saved.length, 2); assert.equal(saved[1].timedOut, true);
  assert.equal(saved[1].error.code, 'ETIMEDOUT'); assert.notEqual(saved[1].exitCode, 0);
  assert.match(readFileSync(join(output, 'hang.txt'), 'utf8'), /entered/);
  assert(saved[1].finishedAt && saved[1].elapsedMs >= 1000);
});
