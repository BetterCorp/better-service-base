import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { register, verifyArchives, verifyRelease } from './registry-sync.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('require an exact signed tag and successful matching release push', t => {
  const repo = { full_name: 'example/planets' };
  const sha = 'a'.repeat(40);
  const run = { id: 21, repository: repo, head_repository: repo, path: '.github/workflows/release.yml',
    event: 'push', head_branch: 'v1.2.3', status: 'completed', conclusion: 'success', head_sha: sha };
  const check = (args = {}, overrides = {}, responses = {}) => {
    const env = { RELEASE_TAG: 'v1.2.3', GITHUB_REF: 'refs/heads/master', RELEASE_RUN_ID: '21',
      GITHUB_REPOSITORY: repo.full_name, RUNNER_TEMP: scratch(t), SIGNER_KEY: 'ssh-ed25519 ' + 'x'.repeat(68), ...args };
    const seen = [];
    const result = verifyRelease(env, { ...run, ...overrides }, (...command) => {
      seen.push(command);
      if (command[1] === '-t') return responses.kind ?? 'tag';
      if (command[0] === '-c' && responses.badSignature) throw new Error('Rejected signature');
      if (command[0] === 'merge-base' && responses.unrelated) throw new Error('Unrelated commit');
      return ['object ' + sha, 'type commit', 'tag ' + (responses.name ?? 'v1.2.3'), '-----END SSH SIGNATURE-----'].join('\n');
    });
    assert.ok(seen.some(cmd => cmd.includes('verify-tag') && cmd.at(-1) === 'refs/tags/v1.2.3'));
    assert.ok(seen.some(cmd => cmd.includes('--is-ancestor')));
    return result;
  };
  assert.equal(check(), sha);
  for (const changes of [{ GITHUB_REF: 'refs/heads/other' }, { RELEASE_TAG: 'v1.2.3/other' },
    { RELEASE_RUN_ID: '22' }, { SIGNER_KEY: '' }]) assert.throws(() => check(changes));
  for (const changes of [{ path: 'test.yml' }, { event: 'pull_request' }, { head_branch: 'v1.2.4' },
    { head_sha: 'b'.repeat(40) }, { conclusion: 'failure' }, { head_repository: { full_name: 'other/planets' } }]) {
    assert.throws(() => check({}, changes));
  }
  for (const failure of [{ badSignature: true }, { unrelated: true }, { name: 'v1.0.0' }, { kind: 'commit' }]) {
    assert.throws(() => check({}, {}, failure));
  }
});

test('verify every expected byte against both metadata and the published package', t => {
  const root = scratch(t);
  const ids = ['base', 'tests', 'planets'];
  const version = '1.2.3';
  const published = new Map();
  function add(id, prefix = 'other') {
    const dir = join(root, 'package-' + prefix + '-' + id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, id + '.tgz');
    writeFileSync(path, id);
    const integrity = 'sha512-' + createHash('sha512').update(id).digest('base64');
    const name = '@bsb/' + id;
    writeFileSync(path + '.json', JSON.stringify({ name, version, integrity }));
    published.set(name + '@' + version, integrity);
    return path;
  }
  const check = () => verifyArchives(root, ids, version, spec => published.get(spec));
  add('base', 'core');
  add('tests');
  assert.throws(check, /Missing or expired/);
  const file = add('planets');
  assert.equal(check().length, 3);
  published.clear();
  assert.throws(check, /npm integrity/);
  add('base', 'core');
  add('tests');
  add('planets');
  writeFileSync(file, 'changed');
  assert.throws(check);
  add('planets');
  add('planets', 'extra');
  assert.throws(check, /duplicate/);
});

test('partial registration reports failures and exclusions without false success', t => {
  const diagnostics = [];
  t.mock.method(console, 'error', text => diagnostics.push(text));
  const plan = [{ plugin: 'service-one' }, { plugin: 'service-two' }, { plugin: 'service-three', ignored: true }];
  const reports = [];
  assert.throws(() => register(plan, entry => {
    if (entry.plugin === 'service-two') throw new Error('Rejected');
    assert.equal(entry.plugin, 'service-one');
  }, (_, result) => reports.push(result)), /service-two/);
  assert.deepEqual(reports, ['Registered or unchanged', 'Failed', 'Excluded by package policy']);
  assert.deepEqual(diagnostics, ['service-two failed during registration, verify remote state (no exit status)']);
});

test('sync is manual and isolated from immutable publication', () => {
  const load = name => readFileSync(new URL('../workflows/' + name + '.yml', import.meta.url), 'utf8');
  const release = load('release');
  assert.doesNotMatch(release, /BSB_REGISTRY_TOKEN|publish:client|registry-core-plugins/);
  assert.match(release, /registry sync deferred/);
  const manual = load('registry-sync');
  const workflow = parse(manual);
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.permissions, { contents: 'read', actions: 'read' });
  assert.doesNotMatch(manual, /npm publish|docker push|publish-release-package|id-token:/);
  const steps = workflow.jobs.sync.steps;
  const secretSteps = steps.filter(s => JSON.stringify(s).includes('secrets.'));
  assert.equal(secretSteps.length, 1);
  assert.equal(secretSteps[0].run, 'node .github/scripts/registry-sync.mjs sync');
  assert.ok(steps.findIndex(s => s.run?.endsWith('mjs prepare')) > 0);
  assert.ok(steps.findIndex(s => s.run?.endsWith('mjs prepare')) < steps.indexOf(secretSteps[0]));
});

test('offline release rehearsal verifies, restores and invokes only eligible plugins', t => {
  const scriptDir = fileURLToPath(new URL('.', import.meta.url));
  const version = '1.2.3';
  const matrix = execFileSync(process.execPath, [join(scriptDir, 'node-release.mjs'), 'matrix'], { encoding: 'utf8' });
  const publish = JSON.parse(matrix.split('\n').find(line => line.startsWith('publish=')).slice(8));
  assert.ok(publish.includes('tests') && !publish.includes('base'));
  const root = scratch(t);
  const write = (file, value, mode) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode });
  };
  const env = {
    PATH: root + ':' + process.env.PATH, RUNNER_TEMP: root, RELEASE_TAG: 'v' + version,
    GITHUB_STEP_SUMMARY: join(root, 'report'), npm_config_offline: 'true',
  };
  const run = (stage, extra = {}) => spawnSync(process.execPath, [join(scriptDir, 'registry-sync.mjs'), stage],
    { cwd: root, encoding: 'utf8', env: { ...env, ...extra } });
  // This fake npm handles integrity lookups and installation without network access.
  write(join(root, 'npm'), `#!/bin/sh
set -eu
test -z "\${BSB_REGISTRY_TOKEN:-}"
case "$1" in
  view) cat "$RUNNER_TEMP/$2" ;;
  ci) test "$2" = "--ignore-scripts" ;;
  *) exit 1 ;;
esac
`, 0o755);
  write(join(root, '.github/scripts/node-release.mjs'), readFileSync(join(scriptDir, 'node-release.mjs'), 'utf8'));
  const packages = {};
  const ids = ['base', ...publish];
  function pack(id, badVersion = false) {
    const dir = id === 'base' ? 'nodejs' : 'plugins/' + id;
    const name = '@bsb/' + id;
    packages[dir] = { name, version };
    const source = join(root, 'release', dir);
    const pkg = { name, version, type: 'module', bsb: { publishIgnore: ['service-hidden'] } };
    write(join(source, 'package.json'), pkg);
    const pkgDir = join(root, 'staging', id, 'package');
    write(join(pkgDir, 'package.json'), pkg);
    if (id !== 'tests') {
      const pluginId = 'service-' + id;
      const manifest = { nodejs: [{ id: pluginId }, { id: 'service-hidden' }] };
      write(join(id === 'base' ? pkgDir : source, 'bsb-plugin.json'), manifest);
      write(join(pkgDir, 'lib/schemas', pluginId + '.json'), { pluginId, version: badVersion ? '0.0.1' : version });
    }
    if (id === 'base') {
      write(join(pkgDir, 'lib/scripts/bsb-client-cli.js'), `
import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';
assert.equal(process.env.BSB_REGISTRY_TOKEN, 'synthetic');
assert.deepEqual(process.argv.slice(2, 4), ['publish', '--plugin']);
appendFileSync(process.env.RUNNER_TEMP + '/calls', process.argv[4] + '\\n');
if (process.argv[4] === process.env.FAIL_PLUGIN) {
  console.log('\\x1b[36m→ Uploading image for service-base...\\x1b[0m');
  console.log('private-response-marker');
  console.error('private-diagnostic-marker');
  process.exitCode = 1;
} else if (process.argv[4] === process.env.REJECT_PLUGIN) {
  console.log('Server message quoting → Uploading image for service-base...');
  process.exitCode = 2;
}
`);
    }
    const archive = join(root, 'downloads', 'package-other-' + id, id + '.tgz');
    mkdirSync(dirname(archive), { recursive: true });
    execFileSync('tar', ['-czf', archive, '-C', dirname(pkgDir), 'package']);
    const integrity = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
    write(archive + '.json', { name, version, integrity });
    write(join(root, name + '@' + version), integrity);
  }
  for (const id of ids) pack(id, id === 'base');
  write(join(root, 'release/package-lock.json'), { packages });
  const bad = run('prepare');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /0\.0\.1/);
  assert.ok(!existsSync(join(root, 'sync-plan.json')));
  const nonBase = publish.find(id => id !== 'tests');
  const manifest = join(root, 'release/plugins', nonBase, 'bsb-plugin.json');
  for (const invalid of [null, {}, { nodejs: [] }, { nodejs: [{ id: '../other' }] },
    { nodejs: Array(2).fill({ id: 'service-' + nonBase }) }, { nodejs: [{ id: 'service-missing' }] }]) {
    rmSync(join(root, 'release/packages'), { recursive: true });
    for (const id of ids) pack(id);
    if (invalid === null) rmSync(manifest);
    else write(manifest, invalid);
    const refused = run('prepare');
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /ENOENT|AssertionError/);
    assert.ok(!existsSync(join(root, 'sync-plan.json')));
    assert.ok(!existsSync(join(root, 'calls')));
  }
  rmSync(join(root, 'release/packages'), { recursive: true });
  for (const id of ids) pack(id);
  const valid = run('prepare');
  assert.equal(valid.status, 0, valid.stderr);
  assert.ok(!existsSync(join(root, 'calls')));
  const sync = run('sync', { BSB_REGISTRY_TOKEN: 'synthetic', FAIL_PLUGIN: 'service-base',
    REJECT_PLUGIN: 'service-' + nonBase });
  assert.notEqual(sync.status, 0);
  assert.match(sync.stderr, /Registration failed for service-base/);
  assert.match(sync.stderr, /service-base failed during image upload after schema acceptance \(exit 1\)/);
  assert.ok(sync.stderr.includes('service-' + nonBase + ' failed during registration, verify remote state (exit 2)'));
  assert.doesNotMatch(sync.stdout + sync.stderr + readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'),
    /private-response-marker|private-diagnostic-marker/);
  const calls = readFileSync(join(root, 'calls'), 'utf8').trim().split('\n');
  assert.deepEqual(calls, ids.filter(id => id !== 'tests').map(id => 'service-' + id));
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /service-hidden \| Excluded/);
});
