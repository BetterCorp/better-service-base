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

const fragmentPath = './bsb/config-fragments.json';
const uuid = av.string().pattern('^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');

function fragments(t) {
  const f = fixture(t);
  f.provider.exports[fragmentPath] = fragmentPath;
  f.provider.exports['.'] = './index.js';
  writeFileSync(join(f.installed, 'index.js'), 'throw new Error("provider executed")');
  const document = uuid.export('portable');
  const manifest = { formatVersion: 1, fragments: [{ name: 'IdentifierSchema', document }] };
  const pin = { package: id, version: f.pin.version, fragments: ['IdentifierSchema'] };
  function save(mixed = false) {
    f.install();
    const bytes = JSON.stringify(manifest);
    writeFileSync(join(f.installed, fragmentPath), bytes);
    pin.sha256 = sha256(bytes);
    const bsb = { schemaFragments: [pin], schemaPackages: mixed ? [f.pin] : undefined };
    writeFileSync(join(f.root, 'package.json'), JSON.stringify({ type: 'module', bsb }));
  }
  save();
  return { ...f, document, fragments: manifest.fragments, fragmentPin: pin, save };
}

test('fragment pins are independent, verified before reuse and never relax v1 objects', t => {
  const f = fragments(t);
  const old = f.read().inputs;
  assert.equal(old.length, 2);
  assert.ok(old.at(-1).endsWith(f.fragmentPin.sha256));
  writeFileSync(join(f.installed, fragmentPath), '{}');
  assert.throws(f.read, /digest mismatch/);
  f.document.root.pattern = '^z$';
  f.save();
  assert.notDeepEqual(f.read().inputs, old);
  f.fragmentPin.version = '1.2.4';
  f.save();
  assert.throws(f.read, /identity/);
  f.fragmentPin.version = '1.2.3';
  f.manifest.schemas.push(f.fragments[0]);
  f.install();
  f.select();
  assert.throws(f.read, /versioned AnyVali object/);
});

test('reject invalid fragments even when unselected and correctly pinned', t => {
  const f = fragments(t);
  for (const extra of [
    { definitions: { nested: f.document.root } }, { extensions: { bsb: {} } }, { schemaVersion: '1' },
    ...[{ kind: 'object' }, { kind: 'array' }, { pattern: '^[$' }, { pattern: '^(a+)+$' },
      { ref: 'id' }, { default: '' }, { metadata: { 'bsb.pveOverridable': true } },
    ].map(fields => ({ root: { ...f.document.root, ...fields } })),
  ]) {
    f.fragments[1] = { name: 'Unused', document: { ...f.document, ...extra } };
    f.save();
    assert.throws(f.read);
  }
  f.fragments[1] = { name: 'Settings', document: f.document };
  f.fragmentPin.fragments.push('Settings');
  f.save(true);
  assert.throws(f.read, /Ambiguous/);
});

const fragmentSource = `
import { createConfigSchema, pveOverridable } from '@bsb/base';
import * as av from 'anyvali';
import { IdentifierSchema as Id } from '@example/settings';
const Fields = av.object({
  planetId: pveOverridable(Id),
  direct: Id,
  extra: av.optional(av.nullable(Id)),
  plain: av.optional(av.array(Id)),
  ids: av.array(Id).minItems(0).maxItems(2).default([]),
  required: av.array(Id).minItems(1),
});
export const Config = createConfigSchema({ name: 'Fictional planets' }, Fields);
export class Plugin {
  static Config = Config;
}
`;

function extractConfigs(f, scripts) {
  const base = dirname(createRequire(join(f.root, 'package.json')).resolve('@bsb/base/package.json'));
  for (const [service, source] of Object.entries(scripts)) {
    const dir = join(f.root, 'src/plugins', service);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.ts'), source);
  }
  const result = spawnSync(process.execPath, ['--import', 'tsx', join(base, 'lib/scripts/extract-schemas-from-source.js')],
    { cwd: f.root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return service => JSON.parse(readFileSync(join(f.root, 'src/.bsb/schemas', service + '.json'), 'utf8')).configSchema;
}

test('built CLI preserves marked and unmarked UUIDv7 fields, array constraints and v1 mounts', t => {
  const f = fragments(t);
  f.save(true);
  const load = extractConfigs(f, {
    'service-planets': fragmentSource.replace('export class Plugin',
      'export type ConfigInstance = InstanceType<typeof Config>;\nexport class Plugin'),
    'service-mixed': fragmentSource.replace('IdentifierSchema as Id', 'Settings, IdentifierSchema as Id')
      .replace('direct: Id', 'settings: Settings, direct: Id'),
  });
  assert.deepEqual(configOverridePaths(load('service-mixed')), ['planetId', 'settings.enabled']);
  const doc = load('service-planets');
  assert.deepEqual(configOverridePaths(doc), ['planetId']);
  const schema = av.importSchema(doc);
  const valid = '01234567-89ab-7abc-8def-0123456789ab';
  const data = { planetId: valid, direct: valid, required: [valid] };
  assert.deepEqual(schema.parse(data), { ...data, ids: [] });
  assert.equal(schema.parse({ ...data, extra: null }).extra, null);
  assert.deepEqual(doc.root.properties.plain, av.optional(av.array(uuid)).export('extended').root);
  assert.deepEqual(schema.parse({ ...data, plain: [valid] }).plain, [valid]);
  assert.deepEqual(schema.parse({ ...data, ids: [valid, valid] }).ids, [valid, valid]);
  assert.throws(() => schema.parse({ ...data, ids: [valid, valid, valid] }));
  assert.throws(() => schema.parse({ ...data, required: [] }));
  for (const bad of [valid.replace('-7', '-4'), valid.replace('-8def', '-cdef'), valid.toUpperCase(), 'invalid']) {
    assert.throws(() => uuid.parse(bad));
    for (const key of ['planetId', 'direct', 'extra', 'ids']) {
      assert.throws(() => schema.parse({ ...data, [key]: key === 'ids' ? [bad] : bad }));
    }
  }
});

test('built CLI matches runtime and portable strict objects and object arrays under both root policies', t => {
  const f = fragments(t);
  f.save(true);
  const source = `
import { createConfigSchema, pveOverridable } from '@bsb/base';
import * as av from 'anyvali';
import { Settings, IdentifierSchema as Id } from '@example/settings';
export const Config = createConfigSchema({ name: 'Fictional moons' }, av.object({
  settings: Settings,
  planetId: pveOverridable(Id),
  direct: av.optional(av.object({ id: Id }).unknownKeys('reject')),
  options: av.optional(av.object({ id: Id }, { unknownKeys: 'reject' })),
  moons: av.array(av.object({ id: Id })).maxItems(3).default([]),
  strict: av.array(av.object({ id: Id }).unknownKeys('reject')).maxItems(3).default([]),
  nested: av.array(av.object({ link: av.object({ id: av.nullable(Id) }) }, { unknownKeys: 'reject' })),
}));
export class Plugin {
  static Config = Config;
}
`;
  const load = extractConfigs(f, {
    'service-default': source,
    'service-strict': source.replace('}));', "}).unknownKeys('reject'));"),
  });
  const shape = { id: uuid };
  const root = av.object({
    settings: av.importSchema(f.entry.document),
    planetId: pveOverridable(uuid),
    direct: av.optional(av.object(shape).unknownKeys('reject')),
    options: av.optional(av.object(shape, { unknownKeys: 'reject' })),
    moons: av.array(av.object(shape)).maxItems(3).default([]),
    strict: av.array(av.object(shape).unknownKeys('reject')).maxItems(3).default([]),
    nested: av.array(av.object({ link: av.object({ id: av.nullable(uuid) }) }, { unknownKeys: 'reject' })),
  });
  const id = '01234567-89ab-7abc-8def-0123456789ab';
  const data = { settings: {}, planetId: id, nested: [{ link: { id: null } }] };
  for (const strict of [false, true]) {
    const doc = load(strict ? 'service-strict' : 'service-default');
    const runtime = strict ? root.unknownKeys('reject') : root;
    assert.deepEqual(doc, JSON.parse(JSON.stringify(runtime.export('extended'))));
    const extracted = av.importSchema(doc);
    assert.deepEqual(extracted.export('portable'), runtime.export('portable'));
    for (const schema of [runtime, extracted, av.importSchema(extracted.export('portable'))]) {
      assert.deepEqual(configOverridePaths(schema.export('portable')), ['planetId', 'settings.enabled']);
      assert.deepEqual(schema.parse(data), { ...runtime.parse(data), moons: [], strict: [] });
      for (const key of ['direct', 'options', 'moons', 'strict']) {
        const array = key === 'moons' || key === 'strict';
        const input = row => ({ ...data, [key]: array ? [row] : row });
        assert.deepEqual(schema.parse(input({ id })), runtime.parse(input({ id })));
        for (const bad of [id.replace('-7', '-4'), 'invalid']) assert.throws(() => schema.parse(input({ id: bad })));
        if (array) {
          assert.equal(schema.parse({ ...data, [key]: Array(3).fill({ id }) })[key].length, 3);
          assert.throws(() => schema.parse({ ...data, [key]: Array(4).fill({ id }) }));
        }
        // AnyVali 1.2 inherits the outer object's policy, even for an explicitly strict child.
        const extra = input({ id, extra: true });
        if (strict) assert.throws(() => schema.parse(extra));
        else assert.deepEqual(schema.parse(extra), runtime.parse(input({ id })));
        if (key !== 'moons') {
          const portable = schema.export('portable');
          const child = av.importSchema({ ...portable, root: portable.root.properties[key] });
          assert.throws(() => child.parse(extra[key]));
        }
      }
    }
  }
});

test('bound total expansion across repeated object and fragment mounts, including shared constants', t => {
  const f = fragments(t);
  f.entry.document.root.properties.large = { kind: 'string', default: 'z'.repeat(540000) };
  f.select();
  f.save(true);
  const { packages } = f.read();
  const generate = input => extractSchemaSource(input, 'service-planets', 'external', f.root, '@bsb/base', '1.0.0', packages);
  const mixed = fragmentSource.replace('IdentifierSchema as Id', 'Settings, IdentifierSchema as Id');
  for (const pair of ['first: Settings, second: Settings', 'first: Shared, second: Shared']) {
    const source = mixed.replace('const Fields', 'const Shared = av.object({ settings: Settings });\nconst Fields')
      .replace('direct: Id', pair);
    assert.throws(() => generate(source), /expansion is too large/);
  }
  const layers = Array.from({ length: 15 }, (_, i) =>
    `const L${i + 1} = av.object({ a: L${i}, b: L${i} });`);
  const source = fragmentSource.replace('const Fields', ['const L0 = Id;', ...layers, 'const Fields'].join('\n'))
    .replace('direct: Id', 'direct: L15');
  assert.throws(() => generate(source), /expansion is too large/);
  assert.throws(() => generate(source.replace('L0 = Id', "L0 = av.array(av.object({ id: Id }).unknownKeys('reject'))")),
    /expansion is too large/);
});

test('reject out-of-scope uses of a shared object mount even without a fragment pin', t => {
  const f = fixture(t);
  const { packages } = f.read();
  const generate = input => extractSchemaSource(input, 'service-planets', 'external', f.root, '@bsb/base', '1.0.0', packages);
  const input = fragmentSource.replace('IdentifierSchema as Id', 'Settings')
    .replace(/const Fields = av\.object\([\s\S]*?\n\}\);/, [
      'const Shared = av.object({ settings: Settings });',
      'const Fields = av.object({ first: Shared, second: Shared });',
    ].join('\n'));
  assert.ok(!generate(input).includes('@example/settings'));
  for (const expr of ['av.array(Shared)', 'pveOverridable(Shared)', 'av.array(Shared).minItems(1)']) {
    assert.throws(() => generate(input.replace('second: Shared', 'second: ' + expr)), /Unsupported or ambiguous/);
  }
});

test('reject a renamed marker even when it only wraps an unrelated local field', t => {
  const f = fragments(t);
  const { packages } = f.read();
  const generate = input => extractSchemaSource(input, 'service-planets', 'external', f.root, '@bsb/base', '1.0.0', packages);
  const input = fragmentSource.replace('pveOverridable(Id)', 'pveOverridable(av.string())');
  assert.ok(generate(input).includes('pveOverridable(av.string())'));
  assert.throws(() => generate(input.replace(', pveOverridable }', ', nullable as pveOverridable }')), /exact named/);
});

test('only explicit config positions accept imported fragments', t => {
  const f = fragments(t);
  f.save(true);
  const { packages } = f.read();
  const generate = input => extractSchemaSource(input, 'service-planets', 'external', f.root, '@bsb/base', '1.0.0', packages);
  assert.ok(!generate(fragmentSource).includes('@example/settings'));
  const mixed = fragmentSource.replace('IdentifierSchema as Id', 'Settings, IdentifierSchema as Id');
  assert.throws(() => generate(mixed.replace('direct: Id', 'direct: av.array(av.object({ id: Id, settings: Settings }))')),
    /Invalid config schema package position/);
  const dual = "av.object({ id: Id }, { unknownKeys: 'reject' }).unknownKeys('reject')";
  for (const expr of [dual, `av.optional(${dual})`, `av.array(${dual})`]) {
    assert.throws(() => generate(fragmentSource.replace('direct: Id', 'direct: ' + expr)),
      /Unsupported or ambiguous schema package reference: Id/, expr);
  }
  for (const expr of [
    "av.object({ id: Id }).unknownKeys('strip')", 'av.object({ id: Id }).unknownKeys(mode)',
    "av.object({ id: Id }).unknownKeys?.('reject')", "av.object({ id: Id })?.unknownKeys('reject')",
    "av.object({ id: Id }).unknownKeys('reject').unknownKeys('reject')",
    "av.object({ id: Id }, { unknownKeys: 'reject', extra: true })",
    "av.object({ id: Id }, { ['unknownKeys']: 'reject' })", 'av.object({ id: Id }, { unknownKeys: mode })',
    "av.object({ id: Id }, { ...options, unknownKeys: 'reject' })", 'av.object({ id: Id }, options)',
    "av.object({ id: Id }, { unknownKeys: 'reject', unknownKeys: 'reject' })",
    'av.array(av.object({ id: pveOverridable(Id) }))', 'av.array(av.object({ child: av.object({ id: pveOverridable(Id) }) }))',
    'av.array(av.object({ id: Id, ...local }))', 'av.array(av.object({ id: av.array(Id) }))',
    'av.array(av.optional(av.object({ id: Id })))', 'av.array(other.object({ id: Id }))',
    'av.array(av.object({ id: Id })).maxItems(n)', 'av.array(av.object({ id: Id })).default([{}])',
    "pveOverridable(av.object({ id: Id }).unknownKeys('reject'))", 'pveOverridable(av.array(av.object({ id: Id })))',
    'av.array(pveOverridable(Id))', 'pveOverridable(av.array(Id))', 'av.array(av.array(Id))',
    'pveOverridable(av.object({ id: Id }))', 'av.array(Id).minItems(1).default([])',
    'av.array(Id).maxItems(n)', 'av.array(Id).minItems(3).maxItems(2)', 'av.array(Id).maxItems(10001)',
    'av.array(Id).default([value])', 'av.array(Id).default(() => [])', 'av.array(Id).other()',
    'av.array(Id).minItems(0).minItems(0)', 'av.array(Id, 2)', 'av.optional(Id, null)',
    'av["array"](Id)', 'av?.array(Id)', 'other(Id)', 'Id()', 'pveOverridable(Id, true)',
  ]) assert.throws(() => generate(fragmentSource.replace('direct: Id', 'direct: ' + expr)), undefined, expr);
  for (const source of [
    fragmentSource.replace('const Fields', 'const Row = av.object({ id: Id });\nconst Fields')
      .replace('direct: Id', 'direct: av.array(Row)'),
    fragmentSource.replace('direct: Id', 'direct: av.array(av.object({ id: Id }))')
      .replace('static Config', 'static EventSchemas = Fields; static Config'),
    fragmentSource.replace('}, Fields);', '}, Id);'),
    fragmentSource.replace('static Config', 'static EventSchemas = Fields; static Config'),
    fragmentSource.replace('export const Config', 'const EventSchemas = Fields;\nexport const Config'),
    fragmentSource.replace('export const Config', 'const Other = Id;\nexport const Config'),
    fragmentSource.replace('export class Plugin', 'const Other = typeof Config;\nexport class Plugin'),
    fragmentSource.replace('export class Plugin', 'class Other extends Config {}\nexport class Plugin'),
    fragmentSource.replace('direct: Id', 'direct: Id, ...local'),
    fragmentSource.replace(', pveOverridable }', ', nullable as pveOverridable }'),
    fragmentSource.replace("from '@bsb/base'", "from '@bsb/base/dev'"),
  ]) assert.throws(() => generate(source));
});
