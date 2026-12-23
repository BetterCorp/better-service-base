import * as assert from 'assert';
import * as av from 'anyvali';
import { configOverridePaths, assertNoConfigOverrides, pveOverridable } from '../../interfaces/config-overrides.js';
import { createConfigSchema, BSBPluginConfig } from '../../base/PluginConfig.js';

describe('PluginConfig', () => {
  it('creates a config class with metadata and schema', () => {
    const schema = av.object({
      setting: pveOverridable(av.string()),
      database: av.object({
        host: av.string(),
        replicas: av.array(av.string()),
      }),
    }, { unknownKeys: 'strip' });

    const Config = createConfigSchema(
      {
        name: 'test-plugin',
        description: 'Test plugin description',
        tags: ['test', 'example'],
      },
      schema,
    );

    const instance = new Config('', '', '', '');
    assert.ok(instance instanceof BSBPluginConfig);
    assert.strictEqual(Config.metadata.name, 'test-plugin');
    assert.deepStrictEqual(Config.metadata.tags, ['test', 'example']);
    assert.deepStrictEqual(configOverridePaths(schema.export('portable')), ['setting']);
    assert.strictEqual(instance.validationSchema, schema);

    assert.throws(() => createConfigSchema(
      {
        name: 'invalid-override-path',
        description: 'Compile-time path validation',
        // @ts-expect-error authoring paths is no longer supported
        envOverridePaths: ['database.missing'],
      },
      schema,
    ), /pveOverridable/);
  });

  it('derives only scalar config fields after composition and portable round trips', () => {
    const numeric = av.object({ integer: pveOverridable(av.int()), rate: pveOverridable(av.float64()), size: pveOverridable(av.uint16()) });
    assert.deepEqual(configOverridePaths(numeric.export('portable')), ['integer', 'rate', 'size']);
    const field = av.string().default('local');
    const nested = av.object({
      host: pveOverridable(field),
      count: pveOverridable(av.optional(av.int32())),
      plain: field,
    });
    const schema = av.object({ first: av.optional(nested), other: av.object({ copy: av.nullable(nested) }) });
    const paths = ['first.count', 'first.host', 'other.copy.count', 'other.copy.host'];
    for (const mode of ['portable', 'extended'] as const) {
      const doc = schema.export(mode);
      assert.deepEqual(configOverridePaths(doc), paths);
      assert.deepEqual(configOverridePaths(av.importSchema(doc).export(mode)), paths);
      assert.throws(() => assertNoConfigOverrides(doc), /only valid on config/);
    }
    assert.equal(field.parse(undefined), 'local');
    assert.throws(() => schema.parse({ first: { count: 'wrong' }, other: { copy: null } }));
  });

  it('rejects ambiguous paths, unsupported grants, and legacy declarations', () => {
    const leaf = pveOverridable(av.string());
    for (const schema of [
      av.object({ 'a.b': leaf }), av.object({ '': leaf }), av.object({ a: av.array(leaf) }),
      av.object({ a: av.record(leaf) }), av.object({ a: av.union([leaf, av.bool()]) }),
      av.object({ parent: av.object({ leaf }).metadata({ 'bsb.pveOverridable': true }) }),
      av.object({ a: av.string().metadata({ 'bsb.pveOverridable': 'true' }) }),
    ]) assert.throws(() => configOverridePaths(schema.export('extended')));
    const doc = av.object({ secret: av.string() }).export('extended');
    assert.throws(() => configOverridePaths({ ...doc, extensions: { bsb: { envOverridePaths: ['secret'] } } }));
    assert.throws(() => configOverridePaths({ ...doc, definitions: { hidden: leaf.export('extended').root } }));
    assert.throws(() => configOverridePaths({ ...doc, root: { kind: 'ref', ref: 'x', metadata: { 'bsb.pveOverridable': true } } }));
    assert.deepEqual(configOverridePaths(doc), []);
    // @ts-expect-error Object parents cannot be marked.
    pveOverridable(av.object({ other: av.string() }));
  });

  it('keeps unmarked local configs independent of untrusted document limits', () => {
    const metadata = { name: 'local', description: 'Local plugin' };
    const schema = av.object({ prototype: av.string() });
    assert.doesNotThrow(() => createConfigSchema(metadata, schema));
    assert.throws(() => configOverridePaths(schema.export('extended')), /forbidden key/);
    const marked = av.object({ prototype: pveOverridable(av.string()) });
    assert.throws(() => createConfigSchema(metadata, marked), /forbidden key/);
  });

  it('supports config classes without a validation schema', () => {
    const Config = createConfigSchema({
      name: 'test-no-config',
      description: 'No config',
    });

    const instance = new Config('', '', '', '');
    assert.strictEqual(instance.validationSchema, undefined);
    assert.strictEqual(instance.metadata?.name, 'test-no-config');
  });

  it('preserves supported metadata fields', () => {
    const Config = createConfigSchema({
      name: 'test-plugin',
      description: 'Test plugin',
      homepage: 'https://example.com',
      repository: 'https://example.com/repo.git',
      image: './plugin.png',
    });

    assert.strictEqual(Config.metadata.homepage, 'https://example.com');
    assert.strictEqual(Config.metadata.repository, 'https://example.com/repo.git');
    assert.strictEqual(Config.metadata.image, './plugin.png');
  });
});
