import { configOverridePaths } from '../interfaces/config-overrides.js';
import { assertSafeSchemaDocument } from '../interfaces/schema-safety.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { isBuiltin } from 'node:module';
import * as path from 'node:path';

const MAX_BYTES = 1024 * 1024;
const EXACT_VERSION = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-(?:alpha|beta|rc|dev)\.(?:0|[1-9]\d*))?$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const RESERVED = new Set(['constructor', 'prototype', '__proto__', 'default']);

type Data = Record<string, unknown>;
export interface PackageConfigSchema {
  document: Data;
  fragment?: true;
}
export type SchemaPackages = Map<string, Map<string, PackageConfigSchema>>;

function object(value: unknown): value is Data {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fields(value: unknown, keys: string[]): asserts value is Data {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('Invalid schema package fields');
  }
}

function name(value: unknown): string {
  if (typeof value !== 'string' || !NAME.test(value) || RESERVED.has(value)) {
    throw new Error('Invalid schema export or path segment');
  }
  return value;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > 128) {
    throw new Error('Expected 1 to 128 schema package entries');
  }
  return value;
}

// No package resolution hooks, conditional targets, symlinks or caller-provided file paths.
function readInstalled(root: string, parts: string[], inputs: string[], expectedDigest?: string): Data {
  let file = root;
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part);
    const stat = fs.lstatSync(file);
    const valid = index < parts.length - 1 ? stat.isDirectory() : stat.isFile() && stat.size <= MAX_BYTES;
    if (!valid) {
      throw new Error(`Invalid schema package file or directory: ${file}`);
    }
  }
  const bytes = fs.readFileSync(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (expectedDigest && digest !== expectedDigest) throw new Error(`Schema digest mismatch for ${file}`);
  inputs.push(`${parts.join('/')}:${digest}`);
  const data: unknown = JSON.parse(bytes.toString('utf8'));
  if (!object(data)) throw new Error(`Expected JSON object in ${file}`);
  return data;
}

function readFragment(document: Data): PackageConfigSchema {
  // Only portable pattern strings. Empty maps are emitted by AnyVali's portable exporter.
  const root = document.root;
  fields(root, ['kind', 'pattern']);
  const empty = (value: unknown) => value === undefined || (object(value) && !Object.keys(value).length);
  if (document.anyvaliVersion !== '1.0' || document.schemaVersion !== '1.1'
    || !empty(document.definitions) || !empty(document.extensions)
    || root.kind !== 'string' || typeof root.pattern !== 'string'
    || !root.pattern.startsWith('^') || !root.pattern.endsWith('$')) {
    throw new Error('Expected a portable string pattern fragment');
  }
  assertSafeSchemaDocument(document);
  // The safety check bounds pattern complexity. Also reject malformed syntax before binding.
  new RegExp(root.pattern);
  return { document, fragment: true };
}

function readSchemas(manifest: Data, kind: 'schemas' | 'fragments', selection: unknown): Map<string, PackageConfigSchema> {
  fields(manifest, ['formatVersion', kind]);
  if (manifest.formatVersion !== 1) throw new Error('Unsupported schema package format');
  const schemas = new Map<string, PackageConfigSchema>();
  const names = new Set<string>();
  function unique(value: unknown): string {
    const key = name(value);
    if (names.has(key)) throw new Error(`Duplicate schema package export: ${key}`);
    names.add(key);
    return key;
  }
  for (const entry of list(manifest[kind])) {
    fields(entry, ['name', 'document']);
    const key = unique(entry.name);
    const document = entry.document;
    fields(document, ['anyvaliVersion', 'schemaVersion', 'root', 'definitions', 'extensions']);
    if (kind === 'fragments') {
      schemas.set(key, readFragment(document));
      continue;
    }
    // Inspect the object for path checks only. Hydrate the original wrapper and its default.
    const root = object(document.root) && document.root.kind === 'optional'
      ? document.root.inner ?? document.root.schema : document.root;
    if ((object(document.root) && document.root.kind === 'optional' && Object.hasOwn(document.root, 'schema') && Object.hasOwn(document.root, 'inner'))
      || document.anyvaliVersion !== '1.0' || document.schemaVersion !== '1.1'
      || (document.definitions !== undefined && !object(document.definitions))
      || !object(root) || root.kind !== 'object' || !object(root.properties)) {
      throw new Error(`Expected a versioned AnyVali object schema for ${key}`);
    }
    const extensions = document.extensions;
    if (extensions !== undefined && (!object(extensions) || (extensions.bsb !== undefined && !object(extensions.bsb)))) {
      throw new Error('Invalid config document extensions');
    }
    configOverridePaths(document);
    schemas.set(key, { document });
  }
  const selected = new Map<string, PackageConfigSchema>();
  for (const key of list(selection).map(name)) {
    const schema = schemas.get(key);
    if (!schema || selected.has(key)) throw new Error(`Missing or duplicate selected config schema: ${key}`);
    selected.set(key, schema);
  }
  return selected;
}

/** Read the same pinned inputs for cache checks and source extraction. */
export function readSchemaPackages(root: string): { packages: SchemaPackages; inputs: string[] } {
  const packages: SchemaPackages = new Map();
  const inputs: string[] = [];
  const project = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  function load(pin: unknown, kind: 'schemas' | 'fragments', seen: Set<string>) {
    fields(pin, ['package', 'version', 'sha256', kind]);
    const id = pin.package;
    if (typeof id !== 'string' || id.length > 214 || !/^(?:@[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9_-]*$/.test(id)
      || isBuiltin(id) || ['@bsb/base', 'anyvali', 'node_modules'].includes(id) || seen.has(id)) {
      throw new Error('Invalid or duplicate schema package name');
    }
    if (typeof pin.version !== 'string' || !EXACT_VERSION.test(pin.version)
      || typeof pin.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pin.sha256)) {
      throw new Error(`Expected exact version and SHA-256 for ${id}`);
    }
    const dir = ['node_modules', ...id.split('/')];
    seen.add(id);
    const file = `config-${kind}.json`;
    const subpath = `./bsb/${file}`;
    const pkg = readInstalled(root, [...dir, 'package.json'], inputs);
    if (pkg.name !== id || pkg.version !== pin.version || !object(pkg.exports) || pkg.exports[subpath] !== subpath) {
      throw new Error(`Installed package identity or ${subpath} export mismatch for ${id}`);
    }
    const manifest = readInstalled(root, [...dir, 'bsb', file], inputs, pin.sha256);
    const selected = packages.get(id) ?? new Map<string, PackageConfigSchema>();
    for (const [key, schema] of readSchemas(manifest, kind, pin[kind])) {
      if (selected.has(key)) throw new Error(`Ambiguous schema package export: ${key}`);
      selected.set(key, schema);
    }
    packages.set(id, selected);
  }
  for (const kind of ['schemas', 'fragments'] as const) {
    const config: unknown = kind === 'schemas' ? project.bsb?.schemaPackages : project.bsb?.schemaFragments;
    const seen = new Set<string>();
    if (config !== undefined) for (const pin of list(config)) load(pin, kind, seen);
  }
  return { packages, inputs };
}
