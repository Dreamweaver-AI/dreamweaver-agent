import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connectHarness } from '@dreamweaver_ai/agent/harness';
import { migrate } from '../../dist/harness/src/persistence/migrations.js';
import { SQLiteStore } from '../../dist/harness/src/persistence/index.js';
import { backupDomain, restoreOffline, inspectDatabase } from '../scripts/domain-ops.mjs';

const output = process.env.T24_OUTPUT;
assert(output);
test('T24 final tool backup hashes stream, preserve closed WAL state, and support pre-epoch formal backups', async () => {
  const directory = join(output, 'tooling'); mkdirSync(directory);
  const source = join(output, 'domain/coordinator.sqlite'), info = inspectDatabase(source);
  const isolation = join(directory, 'isolation.json');
  writeFileSync(isolation, JSON.stringify({ domainID: info.domainID, at: new Date().toISOString(), coordinatorStopped: true, callersIsolated: true, nodesIsolated: true,
    inFlightIDs: [], spoolPaths: [join(output, 'domain/spool/report-spool.sqlite')] }));
  const backup = await backupDomain(source, join(directory, 'backup'), isolation);
  const restored = restoreOffline(backup.output, join(directory, 'restore'));
  assert.equal(inspectDatabase(join(restored.output, 'coordinator.sqlite')).historyHighWater, info.historyHighWater);
  assert.throws(() => new SQLiteStore(join(restored.output, 'coordinator.sqlite')), error => error.info.code === 'STATE_CONFLICT');
  const oldPath = join(directory, 'old-v1.sqlite'), old = new DatabaseSync(oldPath); old.exec('PRAGMA journal_mode=WAL'); migrate(old, 1); old.close();
  const oldInfo = inspectDatabase(oldPath); assert.equal(oldInfo.schema, 1); assert.equal(oldInfo.coordinatorEpoch, 0);
  const oldIsolation = join(directory, 'old-isolation.json');
  writeFileSync(oldIsolation, JSON.stringify({ domainID: oldInfo.domainID, at: new Date().toISOString(), coordinatorStopped: true, callersIsolated: true, nodesIsolated: true,
    inFlightIDs: [], spoolPaths: [] }));
  const oldBackup = await backupDomain(oldPath, join(directory, 'old-backup'), oldIsolation);
  assert.equal(oldBackup.schema, 1);
  writeFileSync(join(directory, 'tool-check.json'), JSON.stringify({ status: 'passed', at: new Date().toISOString(), source: info, backup, restored, oldBackup }, null, 2));
});

test('T24 foreground host config uses environment credentials and closes its own service', { timeout: 15000 }, async t => {
  const directory = join(output, 'host-launcher'); mkdirSync(directory);
  const marker = `t24-launcher-${randomUUID()}`, config = join(directory, 'host.json');
  writeFileSync(config, JSON.stringify({ databasePath: join(directory, 'coordinator.sqlite'), port: 0, credentials: [
    { tokenEnv: 'T24_LAUNCHER_TOKEN', grant: { principalID: 'launcher-client', roles: ['client'], operations: ['session.getInfo'], definitions: [] } },
  ] }));
  const child = spawn(process.execPath, ['harness/scripts/coordinator.mjs'], { env: { ...process.env, HARNESS_HOST_CONFIG: config, T24_LAUNCHER_TOKEN: marker }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(child, 'exit'); let log = '', errors = '';
  child.stdout.on('data', bytes => { log += bytes; }); child.stderr.on('data', bytes => { errors += bytes; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  async function line(predicate) {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      for (const text of log.trim().split('\n').filter(Boolean)) { const item = JSON.parse(text); if (predicate(item)) return item; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Host did not reach the expected lifecycle barrier');
  }
  const ready = await line(item => item.state === 'ready');
  const client = await connectHarness({ endpoint: ready.endpoint, tokenProvider: () => marker });
  assert.equal((await client.getInfo()).principalID, 'launcher-client'); await client.close();
  child.stdin.write('inspect\n'); const inspection = await line(item => item.scope === 'none');
  child.stdin.write('close\n'); const [code, signal] = await exited;
  assert.equal(code, 0); assert.equal(signal, null); assert(log.includes('"state":"closed"'));
  assert.equal((log + errors + readFileSync(config)).includes(marker), false);
  writeFileSync(join(directory, 'host-check.json'), JSON.stringify({ status: 'passed', at: new Date().toISOString(), pid: child.pid, ready, inspection, code, signal, markerHits: [] }, null, 2));
  writeFileSync(join(directory, 'host.log'), log + errors);
});
