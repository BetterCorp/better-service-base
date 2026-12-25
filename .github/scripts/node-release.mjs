// Run from the repository root in an isolated CI checkout.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync,
  renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const [command, target] = process.argv.slice(2);
const version = process.env.BSB_VERSION;
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const run = (bin, ...args) => execFileSync(bin, args, { stdio: 'inherit' });
const lock = read('package-lock.json');
const workspaces = new Map();
for (const [dir, pkg] of Object.entries(lock.packages)) {
  if (dir && !dir.includes('node_modules/') && pkg.name?.startsWith('@bsb/') &&
      (command === 'image' || !read(dir + '/package.json').private)) {
    workspaces.set(pkg.name.slice(5), dir);
  }
}
const extras = ['observable-axiom', 'observable-graylog', 'observable-logging-file',
  'observable-opentelemetry', 'observable-pino', 'observable-winston', 'observable-zipkin', 'syslog'];
const core = ['base', 'config-vault'];
const file = id => 'packages/' + id + '.tgz';
const integrity = id => 'sha512-' + createHash('sha512').update(readFileSync(file(id))).digest('base64');

function check(id) {
  assert(workspaces.has(id), 'Unknown workspace ' + id);
  const metadata = read(file(id) + '.json');
  assert.equal(metadata.name, '@bsb/' + id);
  assert.equal(metadata.version, version);
  assert.equal(integrity(id), metadata.integrity);
  const pkg = JSON.parse(execFileSync('tar', ['-xOf', file(id), 'package/package.json']));
  assert.equal(pkg.name, '@bsb/' + id);
  assert.equal(pkg.version, version);
  return pkg;
}

// Adapt only workspace records. Keep all external versions and integrity values locked.
function prepare() {
  for (const [dir, entry] of Object.entries(lock.packages)) {
    if (!dir || dir.includes('node_modules/') || !entry.name?.startsWith('@bsb/')) continue;
    const pkg = read(dir + '/package.json');
    assert.equal(pkg.name, entry.name);
    pkg.version = version;
    entry.version = version;
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies']) {
      for (const name of Object.keys(pkg[section] ?? {})) {
        if (!name.startsWith('@bsb/') || !workspaces.has(name.slice(5))) continue;
        pkg[section][name] = entry[section][name] = '^' + version;
      }
    }
    write(dir + '/package.json', pkg);
  }
  // Old placeholder versions can leave a second @bsb/base below a plugin.
  for (const path of Object.keys(lock.packages)) {
    if (path.includes('/node_modules/@bsb/') && workspaces.has(path.split('/node_modules/@bsb/')[1])) {
      delete lock.packages[path];
    }
  }
  write('package-lock.json', lock);
}

function restore(id) {
  const pkg = check(id);
  const dir = workspaces.get(id);
  run('tar', '-xzf', file(id), '--strip-components=1', '-C', dir);
  for (const [name, path] of Object.entries(pkg.bin ?? {})) {
    chmodSync(dir + '/' + path, 0o755);
    const bin = 'node_modules/.bin/' + name;
    try { unlinkSync(bin); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    symlinkSync('../../' + dir + '/' + path, bin);
  }
}

function pack(id) {
  const dir = workspaces.get(id);
  mkdirSync('packages', { recursive: true });
  const [packed] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts',
    '--workspace', dir, '--pack-destination', 'packages'], { maxBuffer: 16 * 1024 * 1024 }));
  assert(packed.files.some(f => f.path.startsWith('lib/')), 'Empty release package ' + id);
  renameSync('packages/' + packed.filename, file(id));
  write(file(id) + '.json', { name: packed.name, version, integrity: packed.integrity });
  check(id);
}

function image(profile) {
  const profiles = {
    node: core,
    'node-vault': [...core, ...extras],
    'node-registry': [...core, 'observable-axiom', 'registry'],
  };
  assert(Object.hasOwn(profiles, profile), 'Unknown Node image profile');
  const selected = profiles[profile];
  const dependencies = {};
  const runtime = { type: 'module', private: true, dependencies, scripts: {
    start: 'node node_modules/@bsb/base/lib/cli.js',
    debug: 'BSB_DEBUG=true node node_modules/@bsb/base/lib/cli.js',
    plugins: 'node node_modules/@bsb/base/lib/scripts/list-plugin-search-paths.js'
  } };
  // Project the workspace lock onto a standalone production tree. Replace
  // workspace symlinks with the exact archives, retaining nested dependencies.
  const packages = { '': { dependencies } };
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path.startsWith('node_modules/') && !entry.link) packages[path] = entry;
  }
  for (const id of selected) {
    const pkg = check(id);
    const dir = workspaces.get(id);
    const dest = 'node_modules/' + pkg.name;
    const resolved = 'file:' + file(id);
    dependencies[pkg.name] = resolved;
    packages[dest] = { ...lock.packages[dir], version, dependencies: pkg.dependencies,
      resolved, integrity: integrity(id) };
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (path.startsWith(dir + '/node_modules/') && !path.includes('/node_modules/@bsb/')) {
        packages[dest + path.slice(dir.length)] = entry;
      }
    }
  }
  write('package.json', { ...runtime, overrides: read('package.json').overrides });
  write('package-lock.json', { lockfileVersion: lock.lockfileVersion, packages });
  run('npm', 'ci', '--omit=dev');
  for (const name of Object.keys(dependencies)) {
    const from = createRequire(resolve('node_modules', name, 'package.json'));
    assert.equal(from.resolve('@bsb/base/package.json'), resolve('node_modules/@bsb/base/package.json'));
    assert.equal(read('node_modules/' + name + '/package.json').version, version);
    from.resolve(name);
    dependencies[name] = version;
  }
  assert.deepEqual(readdirSync('node_modules/@bsb').sort(), selected.sort());
  mkdirSync('runtime', { recursive: true });
  unlinkSync('node_modules/.package-lock.json');
  renameSync('node_modules', 'runtime/node_modules');
  write('runtime/package.json', runtime);
}

if (command === 'matrix') {
  const other = [...workspaces.keys()].filter(id => ![...core, ...extras, 'config-vault-google'].includes(id));
  for (const id of [...core, ...extras, 'config-vault-google', 'tests']) assert(workspaces.has(id), id);
  console.log('extras=' + JSON.stringify(extras));
  console.log('other=' + JSON.stringify(other));
  console.log('publish=' + JSON.stringify([...workspaces.keys()].filter(id => id !== 'base')));
} else {
  assert(version, 'Missing BSB_VERSION');
  switch (command) {
    case 'prepare': prepare(); break;
    case 'pack': pack(target); break;
    case 'restore': restore(target); break;
    case 'verify': for (const id of workspaces.keys()) check(id); break;
    case 'image': image(target); break;
    case 'workspace': console.log(workspaces.get(target)); break;
    case 'check': check(target); break;
    default: throw new Error('Unexpected release command ' + command);
  }
}
