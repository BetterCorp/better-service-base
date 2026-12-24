import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const exec = (bin, args, options = {}) => execFileSync(bin, args, { encoding: 'utf8', ...options }).trim();
const git = (...args) => exec('git', args);
const summary = text => appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');

export function verifyRelease(env, run, gitCommand = git) {
  const { RELEASE_TAG: tag, RELEASE_RUN_ID: id, GITHUB_REPOSITORY: repo, RUNNER_TEMP: temp } = env;
  assert.equal(env.GITHUB_REF, 'refs/heads/master');
  assert.match(tag, /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/);
  assert.match(id, /^[1-9]\d{0,18}$/);
  assert.equal(String(run.id), id);
  assert.equal(run.repository.full_name, repo);
  assert.equal(run.head_repository.full_name, repo);
  assert.equal(run.path, '.github/workflows/release.yml');
  assert.equal(run.event, 'push');
  assert.equal(run.head_branch, tag);
  assert.equal(run.status, 'completed');
  assert.equal(run.conclusion, 'success');
  assert.match(run.head_sha, /^[0-9a-f]{40}$/);

  // The trusted key comes from repository settings, never from the selected tag.
  assert.match(env.SIGNER_KEY, /^ssh-ed25519 [A-Za-z0-9+/]{68}$/);
  const signers = resolve(temp, 'allowed_signers');
  writeFileSync(signers, 'release namespaces="git" ' + env.SIGNER_KEY + '\n', { flag: 'wx' });
  const ref = 'refs/tags/' + tag;
  assert.equal(gitCommand('cat-file', '-t', ref), 'tag');
  gitCommand('-c', 'gpg.ssh.allowedSignersFile=' + signers, 'verify-tag', ref);
  const rawTag = gitCommand('cat-file', 'tag', ref);
  assert.ok(rawTag.endsWith('-----END SSH SIGNATURE-----'));
  const [object, type, internalName] = rawTag.split('\n');
  assert.equal(object, 'object ' + run.head_sha);
  assert.equal(type, 'type commit');
  assert.equal(internalName, 'tag ' + tag);
  gitCommand('merge-base', '--is-ancestor', run.head_sha, 'HEAD');
  return run.head_sha;
}

export function verifyArchives(downloads, ids, version, lookup) {
  const expected = new Set(ids);
  assert.equal(expected.size, ids.length);
  assert.ok(expected.has('base') && expected.has('tests'));
  const verified = [];
  for (const dir of readdirSync(downloads, { withFileTypes: true })) {
    assert.ok(dir.isDirectory());
    const [, id] = /^package-(?:core|extra|other)-([a-z0-9-]+)$/.exec(dir.name) ?? [];
    assert.ok(expected.delete(id), 'Unexpected or duplicate package artifact');
    const folder = resolve(downloads, dir.name);
    const files = readdirSync(folder, { withFileTypes: true });
    assert.ok(files.every(entry => entry.isFile()));
    assert.deepEqual(files.map(entry => entry.name).sort(), [id + '.tgz', id + '.tgz.json']);
    const archive = resolve(folder, id + '.tgz');
    const metadata = read(archive + '.json');
    assert.equal(metadata.name, '@bsb/' + id);
    assert.equal(metadata.version, version);
    const digest = 'sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64');
    assert.equal(metadata.integrity, digest);
    assert.equal(lookup(metadata.name + '@' + version), digest, 'Published npm integrity mismatch for ' + id);
    verified.push({ id, archive });
  }
  assert.equal(expected.size, 0, 'Missing or expired package artifacts');
  return verified;
}

function prepare(version) {
  const cwd = resolve('release');
  const tool = resolve('.github/scripts/node-release.mjs');
  const run = (...args) => exec(process.execPath, [tool, ...args], { cwd });
  const line = run('matrix').split('\n').find(value => value.startsWith('publish='));
  const ids = ['base', ...JSON.parse(line.slice('publish='.length))];
  const verified = verifyArchives('downloads', ids, version, spec => exec('npm', [
    'view', spec, 'dist.integrity', '--prefer-online', '--registry=https://registry.npmjs.org',
  ]));
  mkdirSync(resolve(cwd, 'packages'));
  for (const { id, archive } of verified) {
    for (const suffix of ['', '.json']) renameSync(archive + suffix, resolve(cwd, 'packages', id + '.tgz' + suffix));
  }
  run('verify');
  run('prepare');
  exec('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit'], { cwd });
  for (const id of ids) run('restore', id);
  // Some packages keep documentation and the plugin manifest in the signed tree.
  const plan = [];
  for (const id of ids.filter(id => id !== 'tests')) {
    const dir = resolve(cwd, run('workspace', id));
    assert.ok(dir.startsWith(cwd + '/'));
    const pkg = read(resolve(dir, 'package.json'));
    assert.equal(pkg.version, version);
    assert.equal(pkg.name, '@bsb/' + id);
    const plugins = read(resolve(dir, 'bsb-plugin.json')).nodejs;
    assert.ok(Array.isArray(plugins) && plugins.length);
    const names = new Set();
    for (const { id: plugin } of plugins) {
      assert.match(plugin, /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/);
      assert.ok(!names.has(plugin));
      names.add(plugin);
      const ignored = (pkg.bsb?.publishIgnore ?? []).some(value =>
        [plugin, '_/' + plugin, (pkg.bsb?.orgId || '_') + '/' + plugin].includes(value.trim()));
      if (!ignored) {
        const schema = read(resolve(dir, 'lib/schemas', plugin + '.json'));
        assert.equal(schema.pluginId, plugin);
        assert.equal(schema.version, version);
      }
      plan.push({ id, plugin, dir, ignored });
    }
  }
  assert.ok(plan.some(entry => !entry.ignored));
  writeFileSync(resolve(process.env.RUNNER_TEMP, 'sync-plan.json'), JSON.stringify(plan), { flag: 'wx' });
  summary('Verified ' + verified.length + ' release archives against npm before registration.');
}

export function register(plan, publish, report) {
  // Invoke one manifest entry at a time. The existing CLI can exit zero on mixed outcomes.
  const failures = [];
  for (const entry of plan) {
    if (entry.ignored) {
      report(entry, 'Excluded by package policy');
      continue;
    }
    try {
      publish(entry);
      report(entry, 'Registered or unchanged');
    } catch (error) {
      // The CLI announces image upload only after the registry accepts the schema.
      // Never forward raw output, which can include server responses and credentials.
      const uploadStarted = typeof error?.stdout === 'string'
        && /^→ Uploading image for /m.test(stripVTControlCharacters(error.stdout));
      const stage = uploadStarted ? 'image upload after schema acceptance' : 'registration, verify remote state';
      const status = Number.isInteger(error?.status) ? 'exit ' + error.status : 'no exit status';
      console.error(entry.plugin + ' failed during ' + stage + ' (' + status + ')');
      failures.push(entry.plugin);
      report(entry, 'Failed');
    }
  }
  assert.equal(failures.length, 0, 'Registration failed for ' + failures.join(', '));
}

function main(command) {
  const env = process.env;
  const temp = env.RUNNER_TEMP;
  const tag = env.RELEASE_TAG;
  if (command === 'identify') {
    const sha = verifyRelease(env, read(resolve(temp, 'run.json')));
    git('worktree', 'add', '--detach', 'release', sha);
    summary('Verified ' + tag + ' at ' + sha + ' from Release run ' + env.RELEASE_RUN_ID + '.');
  } else if (command === 'prepare') {
    env.BSB_VERSION = tag.slice(1);
    prepare(env.BSB_VERSION);
  } else {
    assert.equal(command, 'sync');
    assert.ok(env.BSB_REGISTRY_TOKEN, 'Missing registry token');
    const cli = resolve('release/nodejs/lib/scripts/bsb-client-cli.js');
    summary('| Package | Plugin | Result |\n| --- | --- | --- |');
    register(read(resolve(temp, 'sync-plan.json')), ({ dir, plugin }) => {
      exec(process.execPath, [cli, 'publish', '--plugin', plugin], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    }, ({ id, plugin }, result) => summary('| ' + id + ' | ' + plugin + ' | ' + result + ' |'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2]);
