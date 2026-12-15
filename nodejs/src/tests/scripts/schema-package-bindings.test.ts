import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as av from 'anyvali';
import { assertSafeSchemaDocument } from '../../interfaces/schema-safety.js';
import { exportPortableSchema, importPortableSchema } from '../../interfaces/schema-types.js';
import { extractSchemaSource } from '../../scripts/extract-schemas-from-source.js';
import { readSchemaPackages } from '../../scripts/schema-packages.js';

describe('external config schema data', () => {
  it('counts controls inside optional object defaults before hydration', () => {
    const choices = Array.from({ length: 100 }, (_, i) => String(i));
    const root = {
      kind: 'optional', default: { selections: Array(100).fill('0') },
      inner: { kind: 'object', properties: {
        selections: { kind: 'array', items: { kind: 'enum', values: choices } },
      } },
    };
    assert.throws(() => assertSafeSchemaDocument({ root }), /maximum render control count/);
  });

  for (const shape of ['object', 'optional', 'optional with default']) {
    it(`hydrates an ${shape} config through named aliases without a provider runtime`, async () => {
      const dir = fs.mkdtempSync(path.join(process.cwd(), '.schema-config-'));
      try {
        const provider = '@example/settings';
        const installed = path.join(dir, 'node_modules', provider);
        const subpath = './bsb/config-schemas.json';
        fs.mkdirSync(path.join(installed, 'bsb'), { recursive: true });
        fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({
          name: provider, version: '1.2.3', exports: { [subpath]: subpath },
        }));
        const settings = av.object({
          title: av.string().default('Welcome'),
          enabled: av.bool().default(true),
          options: av.object({ retries: av.int32().default(3) }, { unknownKeys: 'strip' }).default({}),
        }, { unknownKeys: 'strip' });
        const original = shape === 'object' ? settings : shape === 'optional'
          ? av.optional(settings) : av.optional(settings).default({});
        const paths = ['enabled', 'options.retries'];
        const data = JSON.stringify({ formatVersion: 1, schemas: [{
          name: 'StandardConfigSchema', document: exportPortableSchema(original),
          envOverridePaths: { name: 'StandardEnvOverridePaths', paths },
        }] });
        fs.writeFileSync(path.join(installed, subpath), data);
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
          type: 'module',
          bsb: { schemaPackages: [{
            package: provider, version: '1.2.3', schemas: ['StandardConfigSchema'],
            sha256: createHash('sha256').update(data).digest('hex'),
          }] },
        }));
        const base = path.join(dir, 'base.ts');
        fs.writeFileSync(base, `
  export { createConfigSchema } from "${new URL('../../base/PluginConfig.ts', import.meta.url).href}";
  export { importPortableSchema } from "${new URL('../../interfaces/schema-types.ts', import.meta.url).href}";
  export { exportEventSchemas } from "${new URL('../../interfaces/schema-events.ts', import.meta.url).href}";
  `);
        const source = `
  import { createConfigSchema } from '@bsb/base';
  import {
    StandardConfigSchema as Settings,
    StandardEnvOverridePaths as Paths,
  } from '@example/settings';
  export const Config = createConfigSchema({
    name: 'Example', description: 'Synthetic config', envOverridePaths: Paths,
  }, Settings);
  export class Plugin {
    static Config = Config;
  }
  `;
        const { packages } = readSchemaPackages(dir);
        const generate = (input: string) => extractSchemaSource(
          input, 'service-example', 'external', dir, pathToFileURL(base).href, '2.0.0', packages,
        );
        // Both metadata keys have the same spelling as imported values.
        const aliases = source.replace(/\bSettings\b/g, 'name').replace(/\bPaths\b/g, 'description');
        const generated = generate(aliases);
        assert.ok(!generated.includes(provider));
        for (const expression of ['name', 'description', '{ name }', '{ [name]: true }', 'name.value']) {
          const extra = `const extra = ${expression};\n`;
          assert.throws(() => generate(aliases.replace('export const Config', extra + 'export const Config')),
            /Unsupported or ambiguous schema package reference/);
        }
        const target = path.join(dir, 'extract.ts');
        fs.writeFileSync(target, generated);
        const { __BSB_SCHEMA_RESULT: result } = await import(pathToFileURL(target).href);
        assert.equal(result.pluginId, 'service-example');
        assert.equal(result.displayName, 'Example');
        assert.equal(result.version, '2.0.0');
        assert.deepEqual(result.events, {});
        assert.deepEqual(result.configSchema.extensions.bsb.envOverridePaths, paths);
        const imported = importPortableSchema(result.configSchema);
        assert.deepEqual(result.configSchema.root, exportPortableSchema(original).root);
        if (shape !== 'object') assert.deepEqual(imported.parse(undefined), original.parse(undefined));
        assert.deepEqual(imported.parse({}), { title: 'Welcome', enabled: true, options: { retries: 3 } });
        assert.deepEqual(imported.parse({ enabled: false, options: { retries: 0 } }),
          { title: 'Welcome', enabled: false, options: { retries: 0 } });
        assert.throws(() => generate(source.replace('StandardConfigSchema', 'OtherConfigSchema')), /No selected schema/);
        assert.throws(() => generate(source.replace('StandardEnvOverridePaths', 'OtherPaths')), /matching named/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
