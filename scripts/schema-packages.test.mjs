import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as av from 'anyvali';
import { configOverridePaths, pveOverridable } from '../nodejs/src/interfaces/config-overrides.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { extractSchemaSource } from '../nodejs/src/scripts/extract-schemas-from-source.ts';
import { readSchemaPackages } from '../nodejs/src/scripts/schema-packages.ts';

const id = '@example/settings';
const subpath = './bsb/config-schemas.json';
const sha256 = value => createHash('sha256').update(value).digest('hex');

function fixture(t, providerId = id) {
  const root = mkdtempSync(join(process.cwd(), '.schema-package-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const installed = join(root, 'node_modules', providerId);
  mkdirSync(join(installed, 'bsb'), { recursive: true });
  const provider = { name: providerId, version: '1.2.3', exports: { [subpath]: subpath } };
  const entry = {
    name: 'Settings',
    document: {
      anyvaliVersion: '1.0', schemaVersion: '1.1',
      root: {
        kind: 'object', required: [], unknownKeys: 'strip',
        properties: {
          enabled: { kind: 'bool', default: false, metadata: { 'bsb.pveOverridable': true } },
          options: { kind: 'object', default: {}, properties: { retries: { kind: 'int32', default: 0 } } },
        },
      },
    },
  };
  const manifest = { formatVersion: 1, schemas: [entry] };
  const pin = { package: providerId, version: provider.version, schemas: [entry.name] };
  function install() {
    writeFileSync(join(installed, 'package.json'), JSON.stringify(provider));
    writeFileSync(join(installed, subpath), JSON.stringify(manifest));
  }
  function select() {
    pin.sha256 = sha256(JSON.stringify(manifest));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', bsb: { schemaPackages: [pin] } }));
  }
  install();
  select();
  return { root, installed, provider, manifest, entry, pin, install, select, read: () => readSchemaPackages(root) };
}

test('no selection contributes no package inputs', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'package.json'), '{}');
  assert.deepEqual(f.read(), { packages: new Map(), inputs: [] });
});

test('reads selected data without a JS entry and preserves nested defaults and override paths', t => {
  const f = fixture(t);
  f.manifest.schemas.push({ name: 'OtherSettings', document: f.entry.document });
  f.install();
  f.select();
  const result = f.read();
  const selected = result.packages.get(id);
  assert.deepEqual([...selected.keys()], ['Settings']);
  assert.deepEqual(selected.get('Settings'), { document: f.entry.document });
  assert.deepEqual(result.inputs, [
    `node_modules/${id}/package.json:${sha256(JSON.stringify(f.provider))}`,
    `node_modules/${id}/bsb/config-schemas.json:${f.pin.sha256}`,
  ]);
  writeFileSync(join(f.installed, 'notes.txt'), 'unrelated package asset');
  assert.deepEqual(f.read().inputs, result.inputs);
});

test('accepts exact stable and numbered prerelease pins matching the installed version', t => {
  const f = fixture(t);
  for (const version of ['0.0.0', '12.3.40', '1.2.3-alpha.0', '1.2.3-beta.1', '1.2.3-rc.12', '1.2.3-dev.3']) {
    f.provider.version = version;
    f.pin.version = version;
    f.install();
    f.select();
    assert.ok(f.read().packages.has(id), version);
  }
  f.provider.version = '1.2.3-dev.4';
  f.install();
  assert.throws(f.read, /identity/);
});

test('rejects unsupported version formats even when the installed manifest agrees', t => {
  const f = fixture(t);
  for (const version of [
    '1.2', '01.2.3', '1.02.3', '1.2.03', 'v1.2.3', '1.2.3 ', '^1.2.3', '~1.2.3-rc.1',
    'latest', 'beta', 'file:./settings', '../settings', '1.2.3+build.1', '1.2.3-dev.1+build.1',
    '1.2.3-alpha', '1.2.3-beta.', '1.2.3-rc.01', '1.2.3-dev.-1', '1.2.3-rc.1.2', '1.2.3-next.1',
  ]) {
    f.provider.version = version;
    f.pin.version = version;
    f.install();
    f.select();
    assert.throws(f.read, /Expected exact version/, version);
  }
});

test('checks pins again on reads and changes inputs on a deliberate update', t => {
  const f = fixture(t);
  const old = f.read().inputs;
  f.entry.document.root.properties.enabled.default = true;
  f.install();
  assert.throws(f.read, /digest mismatch/);
  f.select();
  assert.notDeepEqual(f.read().inputs, old);
  f.provider.version = '1.2.4';
  f.install();
  assert.throws(f.read, /identity/);
});

test('a schema without markers contributes no override metadata', t => {
  const f = fixture(t);
  delete f.entry.document.root.properties.enabled.metadata;
  f.install();
  f.select();
  assert.deepEqual(f.read().packages.get(id).get('Settings'), { document: f.entry.document });
  f.entry.document.schemaVersion = '2.0';
  f.install();
  f.select();
  assert.throws(f.read, /versioned AnyVali/);
});

test('requires a single project selection per provider', t => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({ bsb: { schemaPackages: [f.pin, f.pin] } }));
  assert.throws(f.read, /duplicate schema package name/);
});

test('requires a published schema subpath and supported format', t => {
  const f = fixture(t);
  f.manifest.formatVersion = 2;
  f.install();
  f.select();
  assert.throws(f.read, /Unsupported schema package format/);
  f.provider.exports = {};
  f.install();
  assert.throws(f.read, /export mismatch/);
});

test('requires unique, present selections and named exports', t => {
  const f = fixture(t);
  f.pin.schemas = ['AdditionalSettings'];
  f.select();
  assert.throws(f.read, /Missing or duplicate/);
  f.pin.schemas = ['Settings', 'Settings'];
  f.select();
  assert.throws(f.read, /Missing or duplicate/);
  f.pin.schemas = ['Settings'];
  f.manifest.schemas.push(f.entry);
  f.install();
  f.select();
  assert.throws(f.read, /Duplicate schema package export/);
});

test('legacy exports and root lists fail even when the package digest matches', t => {
  const f = fixture(t);
  f.entry.envOverridePaths = { name: 'Paths', paths: ['enabled'] };
  f.install();
  f.select();
  assert.throws(f.read, /Invalid schema package fields/);
  delete f.entry.envOverridePaths;
  f.entry.document.extensions = { bsb: { envOverridePaths: ['enabled'] } };
  f.install();
  f.select();
  assert.throws(f.read, /Legacy envOverridePaths/);
});

test('both portable and extended optional roots retain defaults', t => {
  const f = fixture(t);
  for (const mode of ['extended', 'portable']) {
    f.entry.document = av.optional(av.object({ enabled: pveOverridable(av.bool()) })).default({ enabled: false }).export(mode);
    f.install();
    f.select();
    const document = f.read().packages.get(id).get('Settings').document;
    assert.deepEqual(configOverridePaths(document), ['enabled']);
    assert.deepEqual(av.importSchema(document).parse(undefined), { enabled: false });
  }
});

test('only one optional wrapper around an object is supported at the root', t => {
  const f = fixture(t);
  const inner = f.entry.document.root;
  for (const root of [
    { kind: 'nullable', inner }, { kind: 'optional' }, { kind: 'optional', schema: inner, inner },
    { kind: 'optional', inner: { kind: 'optional', inner } },
    { kind: 'optional', inner: { kind: 'string' } },
    { kind: 'optional', inner: { kind: 'object', properties: [] } },
  ]) {
    f.entry.document.root = root;
    f.install();
    f.select();
    assert.throws(f.read, /versioned AnyVali/);
  }
});

test('built extractor derives fields relative to each explicit config mount', t => {
  const f = fixture(t);
  f.entry.document = av.optional(av.object({
    endpoint: pveOverridable(av.string().default('https://example.test')),
    key: av.optional(pveOverridable(av.string())),
    preview: pveOverridable(av.string().default('preview')),
    enabled: av.bool().default(true),
  })).default({}).export('extended');
  f.install();
  f.select();
  const plugins = join(f.root, 'src/plugins');
  const base = dirname(createRequire(join(f.root, 'package.json')).resolve('@bsb/base/package.json'));
  const extractor = join(base, 'lib/scripts/extract-schemas-from-source.js');
  const source = `
import { createConfigSchema } from '@bsb/base';
import * as av from 'anyvali';
import { Settings as Portal } from '@example/settings';
const ServiceConfig = av.object({
  title: av.string().default('Hello'),
  settings: Portal,
});
export const Config = createConfigSchema({
  name: 'Hello View', description: 'Example',
}, ServiceConfig);
export class Plugin {
  static Config = Config;
}
`;
  const variants = {
    'service-nested': source.replace('settings: Portal,', 'settings: Portal, extra: av.optional(av.object({ copy: Portal })),'),

    'service-local': source.replace('const ServiceConfig', 'const localFields = { label: av.string() }; const ServiceConfig')
      .replace('settings: Portal,', 'settings: Portal, local: av.optional(av.object({ ...localFields })),'),
    'service-hello-view': source,
    'service-namespace': source.replace('as av from', 'as validation from').replaceAll('av.', 'validation.'),
    'service-named': source.replace('* as av', '{ object, string }').replaceAll('av.', ''),
    'service-alias': source.replace('* as av', '{ object as shape, string }')
      .replace('av.object', 'shape').replace('av.string', 'string'),
    'service-bsb': source.replace("import * as av from 'anyvali';", "import { bsb } from '@bsb/base';")
      .replaceAll('av.', 'bsb.'),
  };
  for (const [id, input] of Object.entries(variants)) {
    const dir = join(plugins, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.ts'), input);
  }
  const result = spawnSync(process.execPath, ['--import', 'tsx', extractor], { cwd: f.root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const id of Object.keys(variants)) {
    const { configSchema } = JSON.parse(readFileSync(join(f.root, 'src/.bsb/schemas', id + '.json'), 'utf8'));
    assert.equal(configSchema.extensions.bsb, undefined);
    const expected = ['settings.endpoint', 'settings.key', 'settings.preview'];
    if (id === 'service-nested') expected.unshift('extra.copy.endpoint', 'extra.copy.key', 'extra.copy.preview');
    assert.deepEqual(configOverridePaths(configSchema), expected);
    assert.deepEqual(configSchema.root.properties.settings, f.entry.document.root);
    const schema = av.importSchema(configSchema);
    assert.deepEqual(schema.parse({}), {
      title: 'Hello', settings: { enabled: true, endpoint: 'https://example.test', preview: 'preview' },
    });
    assert.equal(schema.parse({ settings: { enabled: false } }).settings.enabled, false);
  }
  const plugin = join(plugins, 'service-hello-view');
  const { packages } = f.read();
  const generate = input => extractSchemaSource(input, 'service-hello-view', 'external', plugin, '@bsb/base', '1.0.0', packages);
  const inline = source.replace(/const ServiceConfig = av\.object[^;]+;/, '')
    .replace('}, ServiceConfig);', '}, av.object({ settings: Portal }));');
  assert.ok(!generate(inline).includes('@example/settings'));
  for (const input of [
    source.replace("from 'anyvali'", "from 'other-library'"),
    source.replace("import * as av from 'anyvali';", ''),
    source.replace('av.object', 'av.record'),
    source.replace('av.object', 'av["object"]'),
    source.replace('av.object', 'av?.object'),
    variants['service-alias'].replace('object as shape', 'record as shape'),
    variants['service-alias'].replace('object as shape', 'type object as shape'),
    source.replace(/av\.object\(\{[^;]+;/, 'av.object(propertiesUsing(Portal));'),
  ]) {
    assert.throws(() => generate(input), /Expected a static service config/, input);
  }
  assert.throws(() => generate(source.replace('settings: Portal', 'settings: Portal, ...other')),
    /explicit service properties/);
  assert.throws(() => generate(source.replace('settings: Portal', 'settings: Portal, local: av.object({ ...Portal })')),
    /Unsupported or ambiguous schema package reference/);
  assert.throws(() => generate(source.replace('settings: Portal', "['settings']: Portal")),
    /explicit service properties/);
  for (const input of [
    source.replace('settings: Portal', 'settings: Portal, settings: Portal'),
  ]) {
    assert.throws(() => generate(input), /service config property|named binding/);
  }
});
