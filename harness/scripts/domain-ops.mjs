// Trusted host tooling. This is intentionally outside the public SDK export map.
import { createHash } from 'node:crypto';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { SQLiteStore } from '../../dist/harness/src/persistence/index.js';
import { schemaVersion } from '../../dist/harness/src/persistence/migrations.js';
import { restoreQuarantinePath, assertNotRestoredSnapshot } from '../../dist/harness/src/persistence/restore-quarantine.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fileHash(path) {
  const fd = openSync(path, 'r'), digest = createHash('sha256'), chunk = Buffer.allocUnsafe(65536);
  try { for (;;) { const length = readSync(fd, chunk); if (!length) break; digest.update(chunk.subarray(0, length)); } return digest.digest('hex'); }
  finally { closeSync(fd); }
}
function requireThat(ok, message) { if (!ok) throw new Error(message); }
function absolute(path) { requireThat(typeof path === 'string' && isAbsolute(path), 'An absolute path is required'); return resolve(path); }
function regular(path) { path = absolute(path); requireThat(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), 'A regular file is required'); return realpathSync(path); }
function fresh(path) {
  path = absolute(path);
  // Parent must exist. Resolve junctions before allocating; never overwrite evidence.
  const target = join(realpathSync(dirname(path)), basename(path));
  mkdirSync(target);
  return target;
}
function durableJSON(path, value) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}
export function sourceIdentity() {
  const files = {};
  function walk(directory) {
    for (const item of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${item.name}`;
      if (item.isDirectory()) walk(path);
      else if (item.isFile()) files[path] = hash(readFileSync(join(root, path)));
    }
  }
  walk('harness/src'); walk('core/src');
  for (const path of ['package.json', 'package-lock.json', 'tsconfig.build.json', 'core/package.json', 'doc/v1/SPEC.md', 'doc/v1/CONTRACT.md', 'doc/v1/DESIGN.md']) files[path] = hash(readFileSync(join(root, path)));
  return { baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    sdkVersion: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, files };
}
function readOnly(path, fn) {
  const db = new DatabaseSync(regular(path), { readOnly: true, allowExtension: false });
  try { db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000'); return fn(db); }
  finally { db.close(); }
}
function databaseInfo(db) {
  const schema = db.prepare('PRAGMA user_version').get().user_version;
  const epochColumn = db.prepare('PRAGMA table_info(domain)').all().some(column => column.name === 'coordinator_epoch');
  const domain = db.prepare(`SELECT domain_id,protocol_version,${epochColumn ? 'coordinator_epoch' : '0 AS coordinator_epoch'} FROM domain WHERE singleton=1`).get();
  requireThat(domain?.protocol_version === 'harness/1' && schema > 0 && schema <= schemaVersion, 'Not a supported formal Harness database');
  return { domainID: domain.domain_id, schema, coordinatorEpoch: domain.coordinator_epoch,
    historyHighWater: db.prepare('SELECT COALESCE(MAX(sequence),0) n FROM history').get().n };
}
export function inspectDatabase(path) {
  path = regular(path);
  return readOnly(path, db => {
    const info = databaseInfo(db), counts = {};
    for (const table of ['runs', 'actions', 'business_attempts', 'facts', 'history', 'work_items', 'value_manifests', 'value_chunks']) {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) counts[table] = db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;
    }
    const sizes = {};
    for (const suffix of ['', '-wal', '-shm']) sizes[suffix || 'database'] = existsSync(path + suffix) ? statSync(path + suffix).size : 0;
    const valueBytes = counts.value_manifests === undefined ? null : db.prepare('SELECT COALESCE(SUM(total_bytes),0) n FROM value_manifests').get().n;
    const pending = db.prepare('SELECT stage,COUNT(*) n FROM work_items GROUP BY stage').all();
    return { path, ...info, quarantined: existsSync(restoreQuarantinePath(path)), sizes, counts, valueBytes, workStates: pending };
  });
}
function verifySQLite(path) {
  return readOnly(path, db => {
    requireThat(db.prepare('PRAGMA integrity_check').all().every(row => row.integrity_check === 'ok'), 'SQLite integrity check failed');
    requireThat(db.prepare('PRAGMA foreign_key_check').all().length === 0, 'SQLite foreign key check failed');
    return databaseInfo(db);
  });
}
async function snapshot(source, target) {
  const db = new DatabaseSync(regular(source), { readOnly: true, allowExtension: false });
  try { await sqliteBackup(db, target); } finally { db.close(); }
  // Windows FlushFileBuffers requires a writable handle; target is our new file.
  const fd = openSync(target, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); }
}
export async function backupDomain(database, output, isolationRecord) {
  database = regular(database); assertNotRestoredSnapshot(database);
  const record = JSON.parse(readFileSync(regular(isolationRecord), 'utf8'));
  requireThat(record.coordinatorStopped === true && record.callersIsolated === true && record.nodesIsolated === true
    && typeof record.at === 'string' && Number.isFinite(Date.parse(record.at))
    && Array.isArray(record.inFlightIDs) && record.inFlightIDs.every(id => typeof id === 'string' && id.length > 0)
    && Array.isArray(record.spoolPaths) && record.spoolPaths.every(isAbsolute), 'A complete stopped/isolated host attestation is required');
  const before = readOnly(database, databaseInfo);
  requireThat(record.domainID === before.domainID, 'Isolation record domain mismatch');
  output = fresh(output);
  // The record deliberately stores IDs and conditions, never credentials or arbitrary env.
  durableJSON(join(output, 'isolation.json'), { domainID: record.domainID, at: record.at, coordinatorStopped: true,
    callersIsolated: true, nodesIsolated: true, inFlightIDs: record.inFlightIDs });
  await snapshot(database, join(output, 'coordinator.sqlite'));
  const info = verifySQLite(join(output, 'coordinator.sqlite'));
  const after = readOnly(database, databaseInfo);
  requireThat(JSON.stringify(before) === JSON.stringify(after) && JSON.stringify(before) === JSON.stringify(info), 'Source changed during stopped backup');
  const names = ['coordinator.sqlite', 'isolation.json'];
  for (const [index, path] of record.spoolPaths.entries()) {
    readOnly(path, db => {
      const identity = db.prepare('SELECT domain_id,encoding FROM identity').get();
      requireThat(identity?.domain_id === info.domainID && identity.encoding === 'inline', 'Spool domain mismatch or unsupported extended identity; retain and audit separately');
    });
    const name = `spool-${index}.sqlite`;
    await snapshot(path, join(output, name)); names.push(name);
  }
  const manifest = { format: 'harness-stopped-backup-1', createdAt: new Date().toISOString(), ...info,
    source: database, implementation: sourceIdentity(), condition: 'host-attested stopped and isolated; SQLite backup includes committed WAL',
    excluded: ['external services and resources referenced by business JSON', 'credentials and deployment secrets', 'node spools not explicitly listed'],
    files: names.map(name => ({ name, bytes: statSync(join(output, name)).size, sha256: fileHash(join(output, name)) })) };
  durableJSON(join(output, 'manifest.json'), manifest);
  return { output, ...info, files: manifest.files };
}
export function restoreOffline(backupDirectory, output) {
  backupDirectory = realpathSync(absolute(backupDirectory));
  const manifest = JSON.parse(readFileSync(regular(join(backupDirectory, 'manifest.json')), 'utf8'));
  requireThat(manifest.format === 'harness-stopped-backup-1' && Array.isArray(manifest.files)
    && manifest.files.some(file => file.name === 'coordinator.sqlite') && manifest.files.some(file => file.name === 'isolation.json')
    && new Set(manifest.files.map(file => file.name)).size === manifest.files.length, 'Invalid backup manifest');
  for (const file of manifest.files) {
    requireThat(/^(coordinator\.sqlite|isolation\.json|spool-\d+\.sqlite)$/.test(file.name)
      && /^[a-f0-9]{64}$/.test(file.sha256), 'Invalid backup file entry');
    const path = regular(join(backupDirectory, file.name));
    requireThat(statSync(path).size === file.bytes && fileHash(path) === file.sha256, 'Backup file checksum mismatch');
  }
  const info = verifySQLite(join(backupDirectory, 'coordinator.sqlite'));
  requireThat(info.domainID === manifest.domainID && info.schema === manifest.schema
    && info.coordinatorEpoch === manifest.coordinatorEpoch && info.historyHighWater === manifest.historyHighWater, 'Backup identity mismatch');
  output = fresh(output);
  // Install and sync the fail-closed marker BEFORE making any database available.
  // There is intentionally no --activate / --force / marker-release option.
  durableJSON(restoreQuarantinePath(join(output, 'coordinator.sqlite')), { format: 'harness-restore-quarantine-1',
    createdAt: new Date().toISOString(), backupManifestSHA256: hash(readFileSync(join(backupDirectory, 'manifest.json'))),
    domainID: info.domainID, automaticScheduling: 'prohibited', reason: 'May omit acknowledged commits and external effects' });
  for (const file of manifest.files) copyFileSync(join(backupDirectory, file.name), join(output, file.name), 1);
  durableJSON(join(output, 'restore.json'), { ...info, backupDirectory, automaticScheduling: 'prohibited',
    nextStep: 'Offline reconciliation with independent external evidence; no automatic promotion is supported' });
  return { output, ...info, automaticScheduling: 'prohibited' };
}
export function resetDomain(previousDatabase, output) {
  const previous = readOnly(previousDatabase, databaseInfo);
  output = fresh(output);
  const database = join(output, 'coordinator.sqlite');
  const store = new SQLiteStore(database, { deferAuthority: true });
  const domainID = store.domainID; store.close();
  requireThat(domainID !== previous.domainID, 'Domain identity was not replaced');
  durableJSON(join(output, 'new-domain.json'), { createdAt: new Date().toISOString(), previousDomainID: previous.domainID,
    domainID, schema: schemaVersion, implementation: sourceIdentity(), replayed: false,
    externalEffects: 'Old effects and in-flight requests are not revoked' });
  return { output, database, domainID, previousDomainID: previous.domainID, schema: schemaVersion };
}
async function main(args) {
  const [group, ...rest] = args;
  const allowed = { backup: ['database', 'output', 'isolation-record'], restore: ['backup', 'output'], reset: ['previous', 'output'], inspect: ['database'] };
  requireThat(Object.hasOwn(allowed, group), 'Expected backup, restore, reset, or inspect');
  const options = {};
  requireThat(rest.length === allowed[group].length * 2, 'Missing or extra arguments');
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i].slice(2);
    requireThat(rest[i].startsWith('--') && allowed[group].includes(key) && !Object.hasOwn(options, key) && rest[i + 1], 'Unknown or duplicate argument');
    options[key] = absolute(rest[i + 1]);
  }
  requireThat(allowed[group].every(key => options[key]), 'Missing argument');
  const result = group === 'backup' ? await backupDomain(options.database, options.output, options['isolation-record'])
    : group === 'restore' ? restoreOffline(options.backup, options.output)
    : group === 'reset' ? resetDomain(options.previous, options.output) : inspectDatabase(options.database);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(() => { process.stderr.write('Domain operation failed; inspect retained files and OPERATIONS.md.\n'); process.exitCode = 1; });
}
