/**
 * Copyright (C) 2016-2026 BetterCorp (PTY) Ltd
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-BetterCorp-Commercial
 *
 * See LICENSE for details.
 */

import type { BaseSchema, Infer } from 'anyvali';
import { assertSafeSchemaDocument } from './schema-safety.js';

const marker = 'bsb.pveOverridable';
const scalarKinds = new Set([
  'string', 'bool', 'enum', 'number', 'int', 'float32', 'float64',
  'int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64',
]);
type Data = Record<string, unknown>;
function object(value: unknown): value is Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Mark one scalar config field. The deployment still has to opt in. */
export function pveOverridable<T extends BaseSchema<any, any>>(
  schema: T & (NonNullable<Infer<T>> extends string | number | boolean ? unknown : never),
): T {
  return schema.metadata({ [marker]: true });
}

/** Reject unsupported locations even when an importer would discard the annotation. */
function countMarkers(value: unknown, seen?: WeakSet<object>): number {
  let count = 0;
  const stack = [value];
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== 'object' || seen?.has(item)) continue;
    seen?.add(item);
    if (object(item)) {
      if (Object.hasOwn(item, marker)) count++;
      if (object(item.extensions) && object(item.extensions.bsb) && Object.hasOwn(item.extensions.bsb, 'envOverridePaths')) {
        throw new Error('Legacy envOverridePaths are not supported. Use pveOverridable on config fields.');
      }
    }
    for (const child of Object.values(item)) stack.push(child);
  }
  return count;
}

// A local plugin class does not grant permissions. Keep unmarked author schemas
// independent of import/render limits. Document consumers always use the strict path.
export function assertLocalConfigSchema(schema: BaseSchema<any, any>): void {
  const document = schema.export('extended');
  if (countMarkers(document, new WeakSet())) configOverridePaths(document);
}

/** Event schemas cannot declare config capabilities. */
export function assertNoConfigOverrides(document: unknown): void {
  assertSafeSchemaDocument(document);
  if (countMarkers(document)) throw new Error('pveOverridable is only valid on config fields');
}

/** Derive permissions from a complete, validated config document, never a runtime value. */
export function configOverridePaths(document: unknown): string[] {
  assertSafeSchemaDocument(document);
  const expected = countMarkers(document);
  if (!expected) return [];
  const paths: string[] = [];
  function visit(node: unknown, segments: string[], marked = false): void {
    if (!object(node)) return;
    if (Object.hasOwn(node, '$ref') || Object.hasOwn(node, 'ref')) {
      throw new Error('References are unsupported in overridable config schemas');
    }
    if (object(node.metadata) && Object.hasOwn(node.metadata, marker)) {
      if (marked || node.metadata[marker] !== true) throw new Error('Invalid or duplicate pveOverridable marker');
      marked = true;
    }
    if (node.kind === 'optional' || node.kind === 'nullable') {
      if (Object.hasOwn(node, 'inner') === Object.hasOwn(node, 'schema')) throw new Error('Ambiguous config wrapper');
      return visit(node.inner ?? node.schema, segments, marked);
    }
    if (marked) {
      if (!segments.length || typeof node.kind !== 'string' || !scalarKinds.has(node.kind)) {
        throw new Error('pveOverridable requires a scalar config property');
      }
      const path = segments.join('.');
      if (paths.length >= 256 || path.length > 512 || segments.some(key =>
        !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key) || Object.hasOwn(Object.prototype, key))) {
        throw new Error('Unsafe or excessive pveOverridable paths');
      }
      paths.push(path);
      return;
    }
    if (node.kind === 'object' && object(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) {
        if (key.includes('.')) throw new Error('Ambiguous dotted config property');
        visit(child, [...segments, key]);
      }
    }
  }
  if (object(document)) visit(document.root ?? document, []);
  if (paths.length !== expected) throw new Error('Unsupported pveOverridable location in config schema');
  return paths.sort();
}
