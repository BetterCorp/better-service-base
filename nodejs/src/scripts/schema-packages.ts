import { configOverridePaths } from '../interfaces/config-overrides.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { isBuiltin } from 'node:module';
import * as path from 'node:path';

const SUBPATH = './bsb/config-schemas.json';
const MAX_BYTES = 1024 * 1024;
const EXACT_VERSION = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-(?:alpha|beta|rc|dev)\.(?:0|[1-9]\d*))?$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const RESERVED = new Set(['constructor', 'prototype', '__proto__', 'default']);

type Data = Record<string, unknown>;
export interface PackageConfigSchema {
  document: Data;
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

function readSchemas(manifest: Data, selection: unknown): Map<string, PackageConfigSchema> {
  fields(manifest, ['formatVersion', 'schemas']);
  if (manifest.formatVersion !== 1) throw new Error('Unsupported schema package format');
  const schemas = new Map<string, PackageConfigSchema>();
  const names = new Set<string>();
  function unique(value: unknown): string {
    const key = name(value);
    if (names.has(key)) throw new Error(`Duplicate schema package export: ${key}`);
    names.add(key);
    return key;
  }
  for (const entry of list(manifest.schemas)) {
    fields(entry, ['name', 'document']);
    const key = unique(entry.name);
    const document = entry.document;
    fields(document, ['anyvaliVersion', 'schemaVersion', 'root', 'definitions', 'extensions']);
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
  const config: unknown = project.bsb?.schemaPackages;
  if (config === undefined) return { packages, inputs };
  for (const pin of list(config)) {
    fields(pin, ['package', 'version', 'sha256', 'schemas']);
    const id = pin.package;
    if (typeof id !== 'string' || id.length > 214 || !/^(?:@[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9_-]*$/.test(id)
      || isBuiltin(id) || ['@bsb/base', 'anyvali', 'node_modules'].includes(id) || packages.has(id)) {
      throw new Error('Invalid or duplicate schema package name');
    }
    if (typeof pin.version !== 'string' || !EXACT_VERSION.test(pin.version)
      || typeof pin.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pin.sha256)) {
      throw new Error(`Expected exact version and SHA-256 for ${id}`);
    }
    const dir = ['node_modules', ...id.split('/')];
    const pkg = readInstalled(root, [...dir, 'package.json'], inputs);
    if (pkg.name !== id || pkg.version !== pin.version || !object(pkg.exports) || pkg.exports[SUBPATH] !== SUBPATH) {
      throw new Error(`Installed package identity or ${SUBPATH} export mismatch for ${id}`);
    }
    const manifest = readInstalled(root, [...dir, 'bsb', 'config-schemas.json'], inputs, pin.sha256);
    packages.set(id, readSchemas(manifest, pin.schemas));
  }
  return { packages, inputs };
}
