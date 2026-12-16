import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import * as av from 'anyvali';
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
          enabled: { kind: 'bool', default: false },
          options: { kind: 'object', default: {}, properties: { retries: { kind: 'int32', default: 0 } } },
        },
      },
    },
    envOverridePaths: { name: 'SettingsPaths', paths: ['enabled', 'options.retries'] },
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
  assert.deepEqual(selected.get('Settings'), { document: f.entry.document, envOverridePaths: f.entry.envOverridePaths });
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

test('a schema without a path export contributes no override metadata', t => {
  const f = fixture(t);
  delete f.entry.envOverridePaths;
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

test('override metadata must identify distinct scalar properties in the document', t => {
  const f = fixture(t);
  for (const paths of [['enabled', 'enabled'], ['options'], ['options.mode']]) {
    f.entry.envOverridePaths.paths = paths;
    f.install();
    f.select();
    assert.throws(f.read, /override/);
  }
});

test('optional object roots retain defaults and validate paths from the inner object', t => {
  const f = fixture(t);
  const inner = f.entry.document.root;
  inner.properties.options = { kind: 'optional', inner: inner.properties.options };
  f.entry.document.root = { kind: 'optional', inner, default: { enabled: false } };
  f.install();
  f.select();
  assert.deepEqual(f.read().packages.get(id).get('Settings').document, f.entry.document);
  f.entry.envOverridePaths.paths = ['options.missing'];
  f.install();
  f.select();
  assert.throws(f.read, /Unknown config override path/);
});

test('only one optional wrapper around an object is supported at the root', t => {
  const f = fixture(t);
  delete f.entry.envOverridePaths;
  const inner = f.entry.document.root;
  for (const root of [
    { kind: 'nullable', inner }, { kind: 'optional' }, { kind: 'optional', schema: inner },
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

const previewPaths = [
  'betterportal.controlPlaneUrl',
  'betterportal.serviceApiKey',
  'betterportal.previewConfigKey',
];

function previewFixture(t) {
  const f = fixture(t, '@betterportal/plugin-bsb');
  const settings = av.optional(av.object({
    controlPlaneUrl: av.string().default('https://example.test'),
    serviceApiKey: av.optional(av.string()),
    previewConfigKey: av.string().default('preview'),
    enabled: av.bool().default(true),
  })).default({});
  f.entry.document = settings.export('extended');
  f.entry.envOverridePaths = { name: 'BetterPortalPreviewOverridePaths', paths: previewPaths };
  f.install();
  f.select();
  return f;
}

test('preview metadata excludes neighboring settings, unknown paths and other scopes', t => {
  const f = previewFixture(t);
  for (const path of ['betterportal.enabled', 'betterportal.unknown', 'title', 'other.serviceApiKey', 'serviceApiKey']) {
    f.entry.envOverridePaths.paths = [previewPaths[0], path, previewPaths[2]];
    f.install();
    f.select();
    assert.throws(f.read, /override/);
  }
  f.entry.envOverridePaths = { name: 'OtherPaths', paths: previewPaths };
  f.install();
  f.select();
  assert.throws(f.read, /Unknown config override/);
});

test('built extractor mounts only the named preview schema at betterportal', t => {
  const f = previewFixture(t);
  const plugins = join(f.root, 'src/plugins');
  const base = dirname(createRequire(join(f.root, 'package.json')).resolve('@bsb/base/package.json'));
  const extractor = join(base, 'lib/scripts/extract-schemas-from-source.js');
  const source = `
import { createConfigSchema } from '@bsb/base';
import * as av from 'anyvali';
import { Settings as Portal, BetterPortalPreviewOverridePaths } from '@betterportal/plugin-bsb';
const ServiceConfig = av.object({
  title: av.string().default('Hello'),
  betterportal: Portal,
});
export const Config = createConfigSchema({
  name: 'Hello View', description: 'Example', envOverridePaths: BetterPortalPreviewOverridePaths,
}, ServiceConfig);
export class Plugin {
  static Config = Config;
}
`;
  const variants = {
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
    assert.deepEqual(configSchema.extensions.bsb.envOverridePaths, previewPaths);
    assert.deepEqual(configSchema.root.properties.betterportal, f.entry.document.root);
    const schema = av.importSchema(configSchema);
    assert.deepEqual(schema.parse({}), {
      title: 'Hello', betterportal: { enabled: true, controlPlaneUrl: 'https://example.test', previewConfigKey: 'preview' },
    });
    assert.equal(schema.parse({ betterportal: { enabled: false } }).betterportal.enabled, false);
  }
  const plugin = join(plugins, 'service-hello-view');
  const { packages } = f.read();
  const generate = input => extractSchemaSource(input, 'service-hello-view', 'external', plugin, '@bsb/base', '1.0.0', packages);
  const inline = source.replace(/const ServiceConfig = av\.object[^;]+;/, '')
    .replace('}, ServiceConfig);', '}, av.object({ betterportal: Portal }));');
  assert.ok(!generate(inline).includes('@betterportal/plugin-bsb'));
  for (const input of [
    source.replace("from 'anyvali'", "from 'other-library'"),
    source.replace("import * as av from 'anyvali';", ''),
    source.replace('av.object', 'av.record'),
    source.replace('av.object', 'av["object"]'),
    source.replace('av.object', 'av?.object'),
    variants['service-alias'].replace('object as shape', 'record as shape'),
    variants['service-alias'].replace('object as shape', 'type object as shape'),
    source.replace(/av\.object\(\{[^;]+;/, 'av.object(properties);'),
  ]) {
    assert.throws(() => generate(input), /Expected a static service config/);
  }
  assert.throws(() => generate(source.replace('betterportal: Portal', "['betterportal']: Portal")),
    /explicit service properties/);
  for (const input of [
    source.replace('betterportal: Portal', 'other: Portal'),
    source.replace('}, ServiceConfig);', '}, Portal);'),
    source.replace('betterportal: Portal', 'betterportal: Portal, betterportal: Portal'),
  ]) {
    assert.throws(() => generate(input), /service config property|named binding/);
  }
});
