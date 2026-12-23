// Run from the repository root. --sync refreshes notices only, never licence choices.
import assert from 'node:assert/strict';
import { globSync, readFileSync, writeFileSync } from 'node:fs';

const read = path => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const dual = 'AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial';
const mit = read('LICENSE-MIT');
const runtime = read('LICENSE');
const marker = 'SPDX-License-Identifier: ' + dual;
assert(runtime.includes(marker) && runtime.includes('END OF TERMS AND CONDITIONS'));
assert(mit.startsWith('MIT License') && mit.includes('All rights reserved'));

function notice(path, expected) {
  if (process.argv.includes('--sync')) writeFileSync(path, expected);
  assert.equal(read(path) === expected, true, path + ' differs from the canonical notice');
}

const root = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json')).packages;
assert.equal(root.license, dual);
for (const dir of globSync(root.workspaces)) {
  const pkg = JSON.parse(read(dir + '/package.json'));
  const isExample = dir === 'docs' || dir === 'plugins/nodejs/demo-todo-app';
  assert.equal(pkg.license, isExample ? 'MIT' : dual, dir);
  assert.equal(lock[dir].license, pkg.license, dir + ' lock metadata');
  notice(dir + '/LICENSE', isExample ? mit : runtime);
}
notice('docs/public/LICENSE.txt', mit);
for (const dir of ['plugins/contracts/examples', 'plugins/go/examples', 'plugins/dotnet/examples',
  'plugins/rust/native-examples', 'plugins/rust/builtins/examples', 'dotnet/examples']) {
  notice(dir + '/LICENSE', mit);
}

for (const dir of ['rust', 'rust/cli', 'plugins/rust/builtins']) {
  assert.match(read(dir + '/Cargo.toml'), /^license-file = "LICENSE"$/m);
  notice(dir + '/LICENSE', runtime);
}
assert.match(read('plugins/rust/native-examples/Cargo.toml'), /^license = "MIT"$/m);

for (const dir of ['python', 'plugins/python/builtins', 'plugins/python/examples']) {
  const example = dir === 'plugins/python/examples';
  const manifest = read(dir + '/pyproject.toml');
  const expression = example ? 'MIT AND (' + dual + ')' : dual;
  assert(manifest.includes('license = "' + expression + '"'), dir);
  assert(manifest.includes(example ? 'license-files = ["LICENSE", "LICENSE-MIT"]' : 'license-files = ["LICENSE"]'), dir);
  notice(dir + '/LICENSE', runtime);
  if (example) notice(dir + '/LICENSE-MIT', mit);
}

for (const source of ['nodejs/src/scripts/generate-client-types.ts', 'go/tooling/generate.go',
  'python/src/bsb/client_generator.py', 'dotnet/BSB/Tooling/ClientGenerator.cs',
  'rust/src/generator.rs', 'rust/cli/src/tooling.rs']) {
  assert(read(source).includes(marker), source + ' lacks the generated client notice');
}
console.log('BSB licence metadata and notices match.');
