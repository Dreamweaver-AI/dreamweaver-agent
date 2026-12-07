import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { connectHarness } from '@dreamweaver_ai/agent/harness';
import { startCoordinator } from '../../dist/harness/src/bootstrap.js';
import { StaticAuthentication } from '../../dist/harness/src/message/index.js';
import { NodeService } from '../../dist/harness/src/capacity/index.js';
import { NODE_PROTOCOL_CAPABILITY } from '../../dist/harness/src/message/node-protocol-version.js';
import { SQLiteStore } from '../../dist/harness/src/persistence/index.js';
import { ReportSpool } from '../../dist/harness/src/capacity/report-spool.js';
import { migrate, schemaVersion } from '../../dist/harness/src/persistence/migrations.js';
import { ExternalEffectStore } from './fixtures/external-effects.ts';
import { backupDomain, restoreOffline, resetDomain, inspectDatabase } from '../scripts/domain-ops.mjs';

const output = process.env.T24_OUTPUT;
assert(output && isAbsolute(output), 'Run through verify-t24.mjs with a new evidence directory');
const save = (name, value) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const isCode = code => error => error?.info?.code === code && error.info.disposition === 'rejected';
async function until(read, description) {
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    try { const value = await read(); if (value) return value; }
    catch (error) { if (error?.info?.code !== 'TRANSPORT_UNCERTAIN' || error.info.disposition !== 'uncertain') throw error; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out: ${description}`);
}

test('T24 controlled upgrade, stopped backup, rollback quarantine and explicit new domain', { timeout: 60000 }, async t => {
  const started = performance.now(), directory = join(output, 'domain'); mkdirSync(directory);
  const databasePath = join(directory, 'coordinator.sqlite'), spoolDirectory = join(directory, 'spool');
  // Real formal v55 -> v56; no invented downgrade of a v56 database.
  const old = new DatabaseSync(databasePath); old.exec('PRAGMA journal_mode=WAL'); migrate(old, 55);
  const oldDomain = old.prepare('SELECT domain_id FROM domain').get().domain_id; old.close();
  const secret = () => `t24-marker-${randomUUID()}`;
  const clientToken = secret(), workerToken = secret(), dependencyToken = secret();
  const agentRef = { id: 't24.agent', version: '1' }, capacityRef = { id: 't24.effect', version: '1' };
  const authentication = new StaticAuthentication([
    { token: clientToken, grant: { principalID: 't24-client', roles: ['client'], operations: ['session.getInfo', 'client.submit', 'client.getRun', 'client.getRunByRequestKey', 'client.getAction', 'client.listActions', 'client.getHistory', 'client.getCommand', 'client.requestCancel'],
      definitions: [{ kind: 'agent', id: agentRef.id, versions: ['1'] }, { kind: 'capacity', id: capacityRef.id, versions: ['1'] }] } },
    { token: workerToken, grant: { principalID: 't24-worker', roles: ['worker'], operations: [], nodeIDs: ['t24-node'],
      nodeOperations: ['register', 'renew', 'claim', 'report', 'unregister'], definitions: [{ kind: 'agent', id: agentRef.id, versions: ['1'] }, { kind: 'capacity', id: capacityRef.id, versions: ['1'] }] } },
  ]);
  const provider = new ExternalEffectStore(join(output, 'external.sqlite'));
  const providerServer = createServer((req, res) => { void (async () => {
    if (req.headers.authorization !== `Bearer ${dependencyToken}`) { res.writeHead(403).end(); return; }
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const receipt = provider.apply(body.key, body.value, body.writer);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
  })().catch(() => res.destroy()); });
  providerServer.listen(0, '127.0.0.1'); await once(providerServer, 'listening');
  const providerURL = `http://127.0.0.1:${providerServer.address().port}`;
  t.after(async () => { await new Promise(resolve => providerServer.close(resolve)); provider.close(); });
  let admissionOnly = true, claims = 0;
  const originalHandle = NodeService.prototype.handle;
  NodeService.prototype.handle = function(request, ...args) {
    if (request.method === 'claim') {
      claims++;
      // Explicit test scheduling barrier: pure jobs and Run work continue, no Capacity claim is offered.
      if (admissionOnly) request.params.actionAvailable = false;
    }
    return originalHandle.call(this, request, ...args);
  };
  t.after(() => { NodeService.prototype.handle = originalHandle; });
  let coordinator, worker, client;
  t.after(async () => { await worker?.close(); await client?.close(); await coordinator?.close(); });
  const errors = [], bindings = [];
  t.after(() => save('callback-diagnostics.json', { errors, bindings }));
  async function start(port) { coordinator = await startCoordinator({ databasePath, authentication, port,
    node: { sessionTTLms: 30000, assignmentTTLms: 10000, heartbeatMs: 500, pollMs: 10 } }); }
  async function node(endpoint = coordinator.endpoint) {
    worker = await connectHarness({ endpoint, tokenProvider: () => workerToken });
    const node = worker.createNode({ nodeID: 't24-node', concurrency: { runs: 1, actions: 1 }, reportSpool: { directory: spoolDirectory, maxBytes: 1048576 }, onError: error => errors.push(error) });
    node.registerAgent({ ref: agentRef, validateInput() {}, validateOutput() {}, advance({ run, continuation, wake }) {
      return continuation.entry === 'start' ? { kind: 'dispatch', continuation: { entry: 'finish', state: { count: 1 } },
        actions: [{ key: 'effect', kind: 'capacity', target: capacityRef, input: run.input, config: { failCreate: run.config === 'fail-create' } }], wait: { all: ['effect'], timeoutMs: null } }
        : { kind: 'complete', outcome: wake.facts[0].outcome, remainingActions: 'cancel' };
    } });
    node.registerCapacity({ ref: capacityRef, validateInput() {}, validateOutput() {}, async execute(input, context) {
      assert.equal(context.deps.token, dependencyToken);
      await context.saveCheckpoint({ step: 'before-request' });
      const response = await fetch(providerURL, { method: 'POST', headers: { authorization: `Bearer ${context.deps.token}` },
        body: JSON.stringify({ key: context.actionID, value: input, writer: { attemptID: context.attemptID, epoch: context.attemptNumber, pid: process.pid } }) });
      assert.equal(response.status, 200);
      return { payload: { kind: 'succeeded', value: await response.json() }, evidence: { provider: 'independent-sqlite' }, measurements: [{ name: 'requests', value: 1, unit: 'request' }] };
    } }, { create(context) {
      bindings.push({ phase: context.phase, actionID: context.actionID });
      if (context.config.failCreate) throw new Error(dependencyToken);
      return { token: dependencyToken };
    }, dispose() { throw new Error(dependencyToken); } });
    await node.start(); return node;
  }
  await start();
  client = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => clientToken });
  const binding = client.binding; assert.equal(binding.domainID, oldDomain);
  let activeNode = await node();
  const request = { requestKey: 't24-original', agent: agentRef, input: 'x'.repeat(70000), config: {} };
  const receipt = await client.client.submit(request);
  const action = await until(async () => (await client.client.listActions({ runID: receipt.runID })).items[0], 'accepted Action before intent');
  assert.equal(action.executionCount, 0); assert.equal(action.latestAttempt, null); assert.equal(provider.records().requests.length, 0);
  // A read-only audit connection keeps the committed WAL present across writer close.
  // The backup must include those committed pages, rather than copying the main file.
  const walWitness = new DatabaseSync(databasePath, { readOnly: true });
  walWitness.exec('BEGIN'); walWitness.prepare('SELECT COUNT(*) FROM history').get();
  t.after(() => { try { walWitness.close(); } catch { /* already closed */ } });
  assert((await activeNode.stop({ mode: 'drain', timeoutMs: 5000 })).stopped);
  assert((await worker.close()).stopped); worker = undefined; await coordinator.close();
  const baseline = inspectDatabase(databasePath); assert.equal(baseline.schema, schemaVersion);
  assert(baseline.sizes['-wal'] > 0); assert(baseline.counts.value_chunks > 0);
  save('before-backup.json', { baseline, receipt, action, schedulingBarrier: 'actionAvailable=false before real claim handler', provider: provider.records() });
  const isolationPath = join(output, 'isolation.json');
  save('isolation.json', { domainID: binding.domainID, at: new Date().toISOString(), coordinatorStopped: true, callersIsolated: true, nodesIsolated: true,
    inFlightIDs: [receipt.runID, action.id], spoolPaths: [join(spoolDirectory, 'report-spool.sqlite')] });
  const backup = await backupDomain(databasePath, join(output, 'backup'), isolationPath); save('backup-result.json', backup);
  walWitness.close();
  // Continue the original (non-rolled-back) history and produce independently recorded effects AFTER backup.
  admissionOnly = false; await start(); activeNode = await node();
  await client.close(); client = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => clientToken });
  const completed = await until(async () => { const run = await client.client.getRun({ runID: receipt.runID }); return run.outcome && run; }, 'original task completes after backup');
  assert.equal(completed.outcome.kind, 'succeeded');
  const receipts = [receipt];
  for (let index = 1; index < 8; index++) {
    const saved = await client.client.submit({ ...request, requestKey: `t24-small-${index}`, input: 'y'.repeat(1024) }); receipts.push(saved);
    await until(async () => (await client.client.getRun({ runID: saved.runID })).outcome, `bounded task ${index}`);
  }
  const failed = await client.client.submit({ ...request, requestKey: 't24-create-failed', input: 'create-failure', config: 'fail-create' });
  const failedAction = await until(async () => {
    const item = (await client.client.listActions({ runID: failed.runID })).items[0];
    return item?.blocked?.code === 'STATE_CONFLICT' && item.blocked.message === 'Capacity dependency creation failed' && item;
  }, 'dependency failure without dispatch');
  assert.equal(provider.records().requests.some(row => row.key === failedAction.id), false);
  await client.client.requestCancel({ requestKey: 't24-cancel-failed-create', runID: failed.runID, reason: 'operational probe complete' });
  assert((await activeNode.stop({ mode: 'drain', timeoutMs: 5000 })).stopped);
  assert((await worker.close()).stopped); worker = undefined;
  const authoritativeAction = await client.client.getAction({ actionID: action.id });
  const history = await client.client.getHistory({ subject: { kind: 'action', actionID: action.id } });
  save('public-results.json', { completed, authoritativeAction, history, receipts, failedAction, errors, bindings });
  const capacity = inspectDatabase(databasePath); capacity.elapsedMs = performance.now() - started; capacity.rssBytes = process.memoryUsage().rss;
  capacity.spoolBytes = readdirSync(spoolDirectory).reduce((n, name) => n + statSync(join(spoolDirectory, name)).size, 0);
  save('capacity.json', capacity); save('external-effects.json', provider.records());
  assert.equal(provider.records().requests.length, 8); assert.equal(provider.records().effects.length, 8);
  await coordinator.close();
  const restore = restoreOffline(join(output, 'backup'), join(output, 'restored')); save('restore-result.json', restore);
  const restoredDatabase = join(restore.output, 'coordinator.sqlite');
  const restoredInfo = inspectDatabase(restoredDatabase); assert.equal(restoredInfo.historyHighWater, baseline.historyHighWater);
  const raw = new DatabaseSync(restoredDatabase, { readOnly: true });
  assert.equal(raw.prepare("SELECT json_extract(snapshot_json,'$.executionCount') n FROM actions WHERE id=?").get(action.id).n, 0); raw.close();
  const claimBarrier = claims;
  for (const options of [{}, { deferAuthority: true }, { coordinatorEpoch: restoredInfo.coordinatorEpoch }])
    assert.throws(() => new SQLiteStore(restoredDatabase, options), isCode('STATE_CONFLICT'));
  await assert.rejects(startCoordinator({ databasePath: restoredDatabase, authentication }), isCode('STATE_CONFLICT'));
  assert.equal(claims, claimBarrier); assert.equal(inspectDatabase(restoredDatabase).coordinatorEpoch, restoredInfo.coordinatorEpoch);
  save('restore-barrier.json', { stage: 'before database open/migrate/claim/listen/scheduler', rejectedEntrypoints: ['default-store', 'deferred-store', 'attached-store', 'startCoordinator'],
    before: restoredInfo, after: inspectDatabase(restoredDatabase), missingIntentDespiteExternalReceipt: action.id, claimsBefore: claimBarrier, claimsAfter: claims });
  const reset = resetDomain(databasePath, join(output, 'new-domain')); save('reset-result.json', reset);
  assert.notEqual(reset.domainID, binding.domainID);
  // Reuse the old endpoint to exercise the actual old Session binding check.
  const oldPort = Number(new URL(coordinator.endpoint).port);
  coordinator = await startCoordinator({ databasePath: reset.database, authentication, port: oldPort });
  // The first reused TCP socket can correctly fail as transport-uncertain.
  // Requery only this read until a definitive response checks the old binding.
  await until(async () => {
    try { await client.getInfo(); assert.fail('Old Session crossed domain reset'); }
    catch (error) { if (isCode('SESSION_MISMATCH')(error)) return true; throw error; }
  }, 'old Session is definitively rejected by the new domain');
  await assert.rejects(client.client.submit(request), isCode('SESSION_MISMATCH'));
  const oldNodeResponse = await fetch(`${coordinator.endpoint}/v1/node`, { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${workerToken}`, 'harness-node-capability': NODE_PROTOCOL_CAPABILITY },
    body: JSON.stringify({ protocolVersion: 'harness/1', requestID: 'old-worker-reset', binding: { ...binding, principalID: 't24-worker' },
      method: 'renew', params: { nodeID: 't24-node', incarnation: 'old-incarnation', renewRequestID: 'old-renew' } }) });
  const oldNodeEnvelope = await oldNodeResponse.json();
  assert.equal(oldNodeEnvelope.error.code, 'SESSION_MISMATCH');
  const newClient = await connectHarness({ endpoint: coordinator.endpoint, tokenProvider: () => clientToken });
  assert.equal(await newClient.client.getCommand({ requestKey: request.requestKey }), null);
  assert.equal(await newClient.client.getRunByRequestKey({ requestKey: request.requestKey }), null);
  await assert.rejects(newClient.client.submit({ ...request, requestKey: 'explicit-new-request' }), isCode('VERSION_UNAVAILABLE'));
  assert.throws(() => new ReportSpool(spoolDirectory, 1048576, { domainID: reset.domainID, principalID: 't24-worker' }, 't24-node'), isCode('SESSION_MISMATCH'));
  const newInfo = inspectDatabase(reset.database); assert.equal(newInfo.counts.runs, 0); assert.equal(newInfo.counts.actions, 0);
  save('reset-barrier.json', { previousDomainID: binding.domainID, newDomainID: reset.domainID, oldSessionRejected: true, oldRequestRejected: true, oldSpoolRejected: true,
    oldNodeResponse: oldNodeEnvelope, newDomain: newInfo, retainedOldDomain: inspectDatabase(databasePath), independentEffectsRetained: provider.records().effects.length });
  await newClient.close(); await client.close(); client = undefined; await coordinator.close();
  // Scan only dedicated test markers, including binary DB/WAL/spool and captured diagnostics.
  const hits = []; let scanned = 0;
  function scan(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) scan(path);
      else { scanned++; const data = readFileSync(path); if ([clientToken, workerToken, dependencyToken].some(marker => data.includes(Buffer.from(marker)))) hits.push(path); }
    }
  }
  scan(output); save('secret-scan.json', { scannedFiles: scanned, markerCount: 3, hits }); assert.deepEqual(hits, []);
  save('operations-summary.json', { status: 'passed', at: new Date().toISOString(), schema: schemaVersion, upgradeFrom: 55, taskLimit: 9,
    successfulTasks: 8, payloadUTF8Bytes: [70000, ...Array(7).fill(1024)], failedCreateTasks: 1, externalRequests: 8, externalEffects: 8,
    rollbackScheduling: 'blocked before all runtime assembly', powerFailure: 'not tested', processKill: 'not performed', elapsedMs: performance.now() - started });
});

test('T24 operation CLI rejects empty/unknown groups, relative paths, overwrite and corrupt backup', () => {
  assert.equal(JSON.parse(readFileSync(join(output, 'operations-summary.json'))).status, 'passed');
  const cli = 'harness/scripts/domain-ops.mjs';
  for (const args of [[], ['unknown'], ['inspect'], ['inspect', '--database', 'relative.sqlite'], ['inspect', '--database', output, '--extra', output]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' }); assert.equal(result.status, 1);
  }
  assert.throws(() => resetDomain(join(output, 'domain/coordinator.sqlite'), join(output, 'new-domain')));
  assert.throws(() => restoreOffline(join(output, 'backup'), join(output, 'restored')));
  const manifestPath = join(output, 'backup/manifest.json'), original = readFileSync(manifestPath);
  const corrupt = JSON.parse(original); corrupt.files[0].sha256 = '0'.repeat(64);
  // Negative manifest is in a NEW evidence directory; preserve the original backup untouched.
  const bad = join(output, 'bad-backup'); mkdirSync(bad);
  writeFileSync(join(bad, 'manifest.json'), JSON.stringify(corrupt));
  assert.throws(() => restoreOffline(bad, join(output, 'must-not-exist')));
  assert.equal(statSync(manifestPath).size, original.length);
});
