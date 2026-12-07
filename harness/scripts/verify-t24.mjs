import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { platform, release, arch } from 'node:os';
import { runStep } from './t24-step.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const [group, target, ...extra] = process.argv.slice(2);
if (!['all', 'types', 'operations', 'audit'].includes(group) || !target || extra.length) {
  process.stderr.write('Usage: node harness/scripts/verify-t24.mjs all|types|operations|audit <NEW output directory>\n'); process.exit(1);
}
const output = resolve(root, target), artifacts = resolve(root, '.artifacts');
const part = relative(artifacts, output);
if (!part || isAbsolute(part) || part === '..' || part.startsWith('..\\') || part.startsWith('../')) throw new Error('Output must be a new child of package/.artifacts');
// Resolve existing parents too, so a junction cannot redirect task evidence.
if (realpathSync(dirname(output)).toLowerCase() !== realpathSync(artifacts).toLowerCase()) throw new Error('Output must be directly under package/.artifacts');
mkdirSync(output);
const save = (name, value) => writeFileSync(join(output, name), JSON.stringify(value, null, 2) + '\n');
const sha = path => createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15000, killSignal: 'SIGKILL', windowsHide: true });
const startedAt = new Date().toISOString();
save('environment.json', { startedAt, timezone: 'Asia/Shanghai', output, cwd: root, node: process.version, sqlite: process.versions.sqlite,
  platform: platform(), release: release(), arch: arch(), baseCommit: git(['rev-parse', 'HEAD']).trim(),
  typescript: JSON.parse(readFileSync(join(root, 'node_modules/typescript/package.json'))).version,
  tsx: JSON.parse(readFileSync(join(root, 'node_modules/tsx/package.json'))).version });
writeFileSync(join(output, 'git-status-before.txt'), git(['status', '--short']));
writeFileSync(join(output, 'package-diff-before.patch'), git(['diff', '--', '.']));
const steps = [];
function step(name, args) {
  runStep(name, args, { root, output, steps });
  process.stdout.write(`${name}: passed\n`);
}
function audit() {
  const paths = [];
  function walk(directory) {
    for (const item of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${item.name}`;
      if (item.isDirectory()) walk(path); else if (item.isFile()) paths.push(path);
    }
  }
  for (const directory of ['harness/src', 'core/src', 'harness/scripts', 'harness/test', 'examples/t21']) walk(directory);
  paths.push('package.json', 'package-lock.json', 'core/package.json', 'tsconfig.build.json', 'doc/v1/SPEC.md', 'doc/v1/CONTRACT.md', 'doc/v1/DESIGN.md', 'doc/v1/TASKS.md', 'doc/v1/ACCEPTANCE.md', 'doc/v1/OPERATIONS.md', 'doc/v1/reports/t24-2026-11-05.md');
  const current = Object.fromEntries(paths.sort().map(path => [path, sha(path)])); save('source-hashes.json', current);
  const comparisons = {};
  for (const report of ['t22-evidence-2026-11-05/manifest.json', 't22-optimization-evidence-2026-11-05/source-hashes.json', 't23-evidence-2026-11-05/source-hashes.json', 't23-optimization-evidence-2026-11-05/source-hashes.json']) {
    const document = JSON.parse(readFileSync(join(root, 'doc/v1/reports', report), 'utf8').replace(/^\uFEFF/, ''));
    // Some older manifests embed metadata; only compare actual path->SHA entries.
    const hashes = document.sourceHashes ?? document.sources ?? document.files ?? document;
    const same = [], changed = [], missing = [];
    for (const [path, value] of Object.entries(hashes)) {
      if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) continue;
      if (!Object.hasOwn(current, path)) missing.push(path); else (current[path] === value ? same : changed).push(path);
    }
    const runtime = path => path.startsWith('harness/src/') || path.startsWith('core/src/');
    const addedRuntime = Object.keys(hashes).filter(runtime).length > 50 ? Object.keys(current).filter(path => runtime(path) && !Object.hasOwn(hashes, path)) : [];
    comparisons[report] = { same, changed, missing, addedRuntime };
  }
  save('historical-source-comparison.json', comparisons);
  const reports = readdirSync(join(root, 'doc/v1/reports')).filter(name => name.endsWith('.md'));
  save('report-hashes.json', Object.fromEntries(reports.map(name => [name, sha('doc/v1/reports/' + name)])));
  process.stdout.write('evidence audit: captured current source and historical comparisons\n');
}
try {
  audit();
  if (['all', 'types', 'operations'].includes(group)) {
    step('build', ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json']);
    copyFileSync(join(root, 'core/package.json'), join(root, 'dist/core/package.json'));
  }
  if (['all', 'types'].includes(group)) {
    step('types-source', ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json']);
    step('types-consumer', ['node_modules/typescript/bin/tsc', '-p', 'harness/test/consumer/tsconfig.json']);
  }
  if (['all', 'operations'].includes(group)) {
    step('runner-deadline', ['--test', 'harness/test/t24-step.test.mjs']);
    step('query-race', ['--import', 'tsx', '--test', 'harness/test/t24-query-race.test.ts']);
    step('operations', ['--import', 'tsx', '--test', '--test-concurrency=1', 'harness/test/t24-operations.test.mjs']);
    step('tooling', ['--test', 'harness/test/t24-tooling.test.mjs']);
    step('architecture', ['--import', 'tsx', '--test', 'harness/test/architecture.test.ts']);
    step('authority', ['--import', 'tsx', '--test', '--test-name-pattern=invalid coordinator|occupied listener|takeover fences|failed authority activation', 'harness/test/coordinator-authority.test.ts']);
  }
  save('summary.json', { group, status: 'passed', startedAt, finishedAt: new Date().toISOString(), steps });
} catch (error) {
  save('summary.json', { group, status: 'failed', startedAt, finishedAt: new Date().toISOString(), message: error.message, steps });
  process.stderr.write(error.message + '\n'); process.exitCode = 1;
}
