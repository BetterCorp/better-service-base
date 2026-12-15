import safeRegex from 'safe-regex2';

const MAX_SCHEMA_RENDER_CONTROLS = 10_000;

/** Bound untrusted schema traversal and reject unsafe patterns before AnyVali import. */
export function assertSafeSchemaDocument(document: unknown): void {
  const stack = [{ value: document, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (++nodes > 10_000) throw new Error('Schema exceeds the maximum node count');
    if (depth > 64) throw new Error('Schema exceeds the maximum nesting depth');
    if (Array.isArray(value)) {
      for (const item of value) stack.push({ value: item, depth: depth + 1 });
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`Schema contains forbidden key ${key}`);
        if (key === 'pattern' && typeof item === 'string' && (item.length > 1024 || !safeRegex(item))) {
          throw new Error('Schema contains an unsafe regular expression');
        }
        stack.push({ value: item, depth: depth + 1 });
      }
    }
  }
  assertSafeSchemaRenderCost(document);
}

interface RenderBudget {
  controls: number;
}

function assertSafeSchemaRenderCost(document: unknown): void {
  const rootDocument = objectValue(document);
  const root = objectValue(rootDocument?.root) ?? rootDocument;
  if (!root) return;
  countSchemaControls(root, undefined, { controls: 0 });
}

function countSchemaControls(rawNode: Record<string, unknown>, rawValue: unknown, budget: RenderBudget): void {
  let node: Record<string, unknown> | null = rawNode;
  let value = rawValue;
  for (let depth = 0; node && depth <= 64; depth += 1) {
    if (value === undefined && Object.hasOwn(node, 'default')) value = node.default;
    if (node.kind !== 'optional' && node.kind !== 'nullable') break;
    node = objectValue(node.inner ?? node.schema);
  }
  if (!node) return;
  if (value === undefined && Object.hasOwn(node, 'default')) value = node.default;

  addControls(budget, 1);
  if (node.kind === 'object') {
    const properties = objectValue(node.properties);
    if (!properties) return;
    const values = objectValue(value);
    for (const [key, child] of Object.entries(properties)) {
      const childNode = objectValue(child);
      if (childNode) countSchemaControls(childNode, values?.[key], budget);
    }
    return;
  }

  if (node.kind === 'array') {
    const itemNode = objectValue(node.items) ?? objectValue(node.item);
    if (!itemNode) return;
    const values = Array.isArray(value) ? value : [];
    for (const item of values) {
      addControls(budget, 1);
      countSchemaControls(itemNode, item, budget);
    }
    countSchemaControls(itemNode, undefined, budget);
    return;
  }

  if (node.kind === 'record') {
    const entries = Object.entries(objectValue(value) ?? {});
    addControls(budget, Math.max(entries.length, 1) * 3);
    return;
  }

  if (node.kind === 'tuple') {
    const items = Array.isArray(node.items) ? node.items : Array.isArray(node.elements) ? node.elements : [];
    const values = Array.isArray(value) ? value : [];
    for (const [index, item] of items.entries()) {
      const itemNode = objectValue(item);
      if (itemNode) countSchemaControls(itemNode, values[index], budget);
    }
    return;
  }

  if (node.kind === 'union') {
    const variants = Array.isArray(node.variants) ? node.variants : Array.isArray(node.schemas) ? node.schemas : [];
    for (const variant of variants) {
      const variantNode = objectValue(variant);
      if (variantNode) countSchemaControls(variantNode, value, budget);
    }
    return;
  }

  if (node.kind === 'enum' && Array.isArray(node.values)) addControls(budget, node.values.length);
}

function addControls(budget: RenderBudget, count: number): void {
  budget.controls += count;
  if (!Number.isSafeInteger(budget.controls) || budget.controls > MAX_SCHEMA_RENDER_CONTROLS) {
    throw new Error('Schema exceeds the maximum render control count');
  }
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
