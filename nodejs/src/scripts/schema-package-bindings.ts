import ts from 'typescript';
import { assertSafeSchemaDocument } from '../interfaces/schema-safety.js';
import type { SchemaPackages } from './schema-packages.js';

const IMPORTER = '__bsbImportConfigDocument';
const MAX_INLINE_BYTES = 1024 * 1024;

// Recognize only the literal array grammar. Never evaluate an argument to discover its value.
function arrayItem(node: ts.CallExpression, factories: ReadonlySet<string>): ts.Expression | undefined {
  const methods = new Set<string>();
  let min = 0;
  // Limit authored bounds only. Plain arrays must match the runtime schema.
  let max: number | undefined;
  let call = node;
  while (!isFactory(call.expression, factories)) {
    const method = call.expression;
    if (!ts.isPropertyAccessExpression(method) || method.questionDotToken || call.questionDotToken
      || !ts.isCallExpression(method.expression) || call.arguments.length !== 1) return;
    const key = method.name.text;
    if (methods.has(key)) return;
    methods.add(key);
    const arg = call.arguments[0];
    if (key === 'default') {
      if (methods.size !== 1 || !ts.isArrayLiteralExpression(arg) || arg.elements.length) return;
    } else {
      if (!ts.isNumericLiteral(arg) || !/^(0|[1-9]\d{0,4})$/.test(arg.getText()) || Number(arg.text) > 10_000) return;
      if (key === 'minItems') min = Number(arg.text);
      else if (key === 'maxItems') max = Number(arg.text);
      else return;
    }
    call = method.expression;
  }
  if (call.questionDotToken || call.arguments.length !== 1 || (max !== undefined && min > max)
    || (methods.has('default') && min > 0)) return;
  return call.arguments[0];
}

function isRejectOptions(node: ts.Expression): boolean {
  if (!ts.isObjectLiteralExpression(node) || node.properties.length !== 1) return false;
  const [prop] = node.properties;
  return ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
    && prop.name.text === 'unknownKeys' && ts.isStringLiteral(prop.initializer) && prop.initializer.text === 'reject';
}

// Match the call to an imported value, independent of the local AnyVali alias.
function isFactory(callee: ts.Expression, factories: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(callee)) return factories.has(callee.text);
  return ts.isPropertyAccessExpression(callee) && !callee.questionDotToken
    && ts.isIdentifier(callee.expression) && factories.has(`${callee.expression.text}.${callee.name.text}`);
}

/**
 * Replace only declared data arguments to the plugin's own createConfigSchema call.
 * The resulting source still goes through the normal recursive module validator.
 */
export function bindPackageConfig(
  source: string,
  packages: SchemaPackages,
  base: string,
  configBinding: string | undefined,
  eventBinding: string | undefined,
  originalSource: string,
): string {
  const file = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = new Set<ts.ImportDeclaration>();
  const bindings = new Map<string, { provider: string; name: string }>();
  const configs: ts.CallExpression[] = [];
  let hasFactory = false;
  let hasMarker = false;
  const arrayFactories = new Set<string>();
  const objectFactories = new Set<string>();
  const baseObjects = new Set<string>();
  const wrappers = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const provider = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      const named = clause?.namedBindings;
      if (provider === base && !clause?.isTypeOnly && named && ts.isNamedImports(named)) {
        if (named.elements.some(item => !item.isTypeOnly && !item.propertyName && item.name.text === 'bsb')) {
          baseObjects.add('bsb.object');
        }
        for (const item of named.elements) {
          if (!item.isTypeOnly && !item.propertyName && ['optional', 'nullable'].includes(item.name.text)) wrappers.add(item.name.text);
        }
        hasFactory ||= named.elements.some(item => !item.isTypeOnly && !item.propertyName && item.name.text === 'createConfigSchema');
        hasMarker ||= named.elements.some(item => !item.isTypeOnly && !item.propertyName && item.name.text === 'pveOverridable');
      }
      if (provider === 'anyvali' && clause && !clause.isTypeOnly && !clause.name && named && !statement.attributes) {
        if (ts.isNamespaceImport(named)) {
          objectFactories.add(`${named.name.text}.object`);
          arrayFactories.add(`${named.name.text}.array`);
          wrappers.add(`${named.name.text}.optional`);
          wrappers.add(`${named.name.text}.nullable`);
        } else {
          for (const item of named.elements) {
            const imported = item.propertyName ?? item.name;
            if (!item.isTypeOnly && ts.isIdentifier(imported) && imported.text === 'array') arrayFactories.add(item.name.text);
            if (!item.isTypeOnly && ['optional', 'nullable'].includes(imported.text)) wrappers.add(item.name.text);
            if (!item.isTypeOnly && ts.isIdentifier(imported) && imported.text === 'object') {
              objectFactories.add(item.name.text);
            }
          }
        }
      }
      if (!packages.has(provider)) continue;
      if (!clause || clause.isTypeOnly || clause.name || !named || !ts.isNamedImports(named) || statement.attributes) {
        throw new Error(`Schema package ${provider} requires named imports`);
      }
      imports.add(statement);
      for (const item of named.elements) {
        if (item.isTypeOnly) continue;
        const local = item.name.text;
        if ((item.propertyName && !ts.isIdentifier(item.propertyName)) || bindings.has(local)) {
          throw new Error(`Ambiguous schema package binding: ${local}`);
        }
        bindings.set(local, { provider, name: item.propertyName?.text ?? local });
      }
    }
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const call = declaration.initializer;
      if (ts.isIdentifier(declaration.name) && declaration.name.text === configBinding && call && ts.isCallExpression(call)
        && ts.isIdentifier(call.expression) && call.expression.text === 'createConfigSchema') configs.push(call);
    }
  }
  if (!imports.size) return source;
  const [call] = configs;
  if (!hasFactory || configs.length !== 1 || call.arguments.length !== 2 || call.questionDotToken
    || !ts.isObjectLiteralExpression(call.arguments[0])) {
    throw new Error('Package config requires a single static Config bound to createConfigSchema(metadata, schema)');
  }
  const metadata = call.arguments[0];
  const edits = new Map<ts.Node, string>();
  for (const statement of imports) edits.set(statement, '');
  for (const prop of metadata.properties) {
    if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
      throw new Error('Package config requires explicit metadata properties');
    }
    if (prop.name.text === 'envOverridePaths') throw new Error('Use pveOverridable on config fields');
  }

  // Substitute data only at statically known config mounts. The normal recursive
  // validator still checks all remaining source, including local field expressions.
  const declarations = file.statements.filter(ts.isVariableStatement)
    .filter(statement => statement.declarationList.flags & ts.NodeFlags.Const)
    .flatMap(statement => [...statement.declarationList.declarations]);
  type Position = 'root' | 'field' | 'marked' | 'item' | 'itemField';
  type Result = 'object' | 'fragment' | false;
  const mounted = new Map<ts.Node, Map<Position, { result: Result; bytes: number }>>();
  const replacements = new Map<object, string>();
  const restricted = new Set<string>();
  const allowed = new Set<ts.Node>();
  let expandedBytes = 0;
  function charge(bytes: number) {
    expandedBytes += bytes;
    if (expandedBytes > MAX_INLINE_BYTES) throw new Error('Config schema package expansion is too large');
  }
  function mount(node: ts.Expression, depth: number, position: Position): Result {
    if (depth > 64) throw new Error('Schema package mount is too deep');
    const insideItem = position === 'item' || position === 'itemField';
    if (ts.isIdentifier(node)) {
      const binding = bindings.get(node.text);
      if (binding) {
        const selected = packages.get(binding.provider)?.get(binding.name);
        if (!selected) throw new Error(`No selected schema for ${node.text}`);
        if (selected.fragment ? position === 'root' : position === 'marked' || insideItem) {
          throw new Error('Invalid config schema package position');
        }
        // Only the checked JSON document is inlined. Never load the provider module.
        let replacement = replacements.get(selected);
        if (!replacement) {
          assertSafeSchemaDocument(selected.document);
          replacement = `${IMPORTER}(${JSON.stringify(selected.document)})`;
          replacements.set(selected, replacement);
        }
        charge(Buffer.byteLength(replacement));
        edits.set(node, replacement);
        return selected.fragment ? 'fragment' : 'object';
      }
      if (insideItem || position === 'marked') return false;
      const matches = declarations.filter(decl => ts.isIdentifier(decl.name) && decl.name.text === node.text);
      if (matches.length !== 1 || !matches[0].initializer) return false;
      const decl = matches[0];
      const cache = mounted.get(decl) ?? new Map<Position, { result: Result; bytes: number }>();
      mounted.set(decl, cache);
      let cached = cache.get(position);
      if (cached) {
        // The extracted schema expands every use, even if the initializer was emitted once.
        charge(cached.bytes);
      } else {
        const before = expandedBytes;
        cache.set(position, { result: false, bytes: 0 });
        const result = mount(matches[0].initializer, depth + 1, position);
        cached = { result, bytes: expandedBytes - before };
        cache.set(position, cached);
      }
      const { result } = cached;
      // Reusing an object alias outside a checked mount would also bypass byte accounting.
      if (result) {
        restricted.add(node.text);
        allowed.add(decl.name);
        allowed.add(node);
      }
      return result;
    }
    if (!ts.isCallExpression(node) || node.questionDotToken) return false;
    if (position !== 'item' && isFactory(node.expression, wrappers) && node.arguments.length === 1) {
      return mount(node.arguments[0], depth + 1, position);
    }
    if (position === 'field') {
      if (hasMarker && ts.isIdentifier(node.expression) && node.expression.text === 'pveOverridable'
        && node.arguments.length === 1) {
        return mount(node.arguments[0], depth + 1, 'marked');
      }
      const item = arrayItem(node, arrayFactories);
      if (item) return mount(item, depth + 1, 'item');
    }
    if (position === 'marked') return false;
    // Inspect the receiver without rewriting either strict form. Only the
    // pinned identifiers are replaced, so AnyVali retains the authored mode.
    let object = node;
    const method = node.expression;
    if (ts.isPropertyAccessExpression(method) && method.name.text === 'unknownKeys') {
      if (method.questionDotToken || node.arguments.length !== 1 || !ts.isStringLiteral(node.arguments[0])
        || node.arguments[0].text !== 'reject' || !ts.isCallExpression(method.expression)
        || method.expression.questionDotToken || method.expression.arguments.length !== 1) return false;
      object = method.expression;
    }
    const anyVali = isFactory(object.expression, objectFactories);
    if (!anyVali && (insideItem || object !== node || !isFactory(object.expression, baseObjects))) return false;
    const [shape, options] = object.arguments;
    if (!shape || !ts.isObjectLiteralExpression(shape)) return false;
    let hasMount: Result = false;
    let explicit = true;
    const keys = new Set<string>();
    for (const prop of shape.properties) {
      if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        explicit = false;
        continue;
      }
      if (keys.has(prop.name.text)) throw new Error('Duplicate service config property');
      keys.add(prop.name.text);
      const child = mount(prop.initializer, depth + 1, insideItem ? 'itemField' : 'field');
      if (child === 'fragment' || !hasMount) hasMount = child;
    }
    // A spread could hide or replace a mount. Unrelated local objects are
    // left to the source validator and the reserved-identifier check below.
    if (hasMount && !explicit) throw new Error('Package config requires explicit service properties');
    if (hasMount === 'fragment' && object.arguments.length !== 1
      && !(anyVali && object.arguments.length === 2 && isRejectOptions(options))) {
      throw new Error('Unexpected config object arguments');
    }
    return hasMount;
  }
  const result = mount(call.arguments[1], 0, 'root');
  if (!result) {
    throw new Error('Expected a static service config with explicit service properties and a named schema package binding');
  }

  // Reject other uses (including calls and static event roots) and name collisions.
  if (result === 'fragment' || hasMarker) {
    // The extractor normalizes BSB imports to a local URL and loses the original export names.
    const original = ts.createSourceFile('index.ts', originalSource, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    const required = new Set<string>();
    if (result === 'fragment') required.add('createConfigSchema');
    // A rewritten import can mark local fields too, even when every fragment is unmarked.
    if (hasMarker) required.add('pveOverridable');
    for (const statement of original.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
        || statement.moduleSpecifier.text !== '@bsb/base' || statement.importClause?.isTypeOnly) continue;
      const named = statement.importClause?.namedBindings;
      if (!named || !ts.isNamedImports(named)) continue;
      for (const item of named.elements) {
        if (!item.isTypeOnly && !item.propertyName) required.delete(item.name.text);
      }
    }
    if (required.size) throw new Error('Config package helpers require exact named imports from @bsb/base');
  }
  if (result === 'fragment' && configBinding && ts.isVariableDeclaration(call.parent)) {
    restricted.add(configBinding);
    allowed.add(call.parent.name);
  }
  const reserved = (id: string) => bindings.has(id) || restricted.has(id) || id === IMPORTER;
  if (reserved((eventBinding ?? 'EventSchemas').split('.')[0])) throw new Error('Package data cannot bind EventSchemas');
  function visit(node: ts.Node): void {
    if (edits.has(node) || allowed.has(node)) return;
    // Erased type references cannot expose values. Class heritage and runtime typeof still can.
    if (ts.isTypeQueryNode(node) || ts.isTypeReferenceNode(node)) return;
    if (ts.isIdentifier(node) && reserved(node.text)) {
      // A literal key does not read the alias. Shorthand and computed keys do.
      const parent = node.parent;
      if ((ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent)) && parent.name === node) return;
      throw new Error(`Unsupported or ambiguous schema package reference: ${node.text}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  for (const [node, replacement] of [...edits].sort(([a], [b]) => b.pos - a.pos)) {
    source = source.slice(0, node.getStart(file)) + replacement + source.slice(node.end);
  }
  return `import { importPortableSchema as ${IMPORTER} } from ${JSON.stringify(base)};\n${source}`;
}
