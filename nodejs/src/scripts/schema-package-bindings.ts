import ts from 'typescript';
import { assertSafeSchemaDocument } from '../interfaces/schema-safety.js';
import type { SchemaPackages } from './schema-packages.js';

const IMPORTER = '__bsbImportConfigDocument';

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
): string {
  const file = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const imports = new Set<ts.ImportDeclaration>();
  const bindings = new Map<string, { provider: string; name: string }>();
  const configs: ts.CallExpression[] = [];
  let hasFactory = false;
  const objectFactories = new Set<string>();
  const wrappers = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const provider = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      const named = clause?.namedBindings;
      if (provider === base && !clause?.isTypeOnly && named && ts.isNamedImports(named)) {
        if (named.elements.some(item => !item.isTypeOnly && !item.propertyName && item.name.text === 'bsb')) {
          objectFactories.add('bsb.object');
        }
        for (const item of named.elements) {
          if (!item.isTypeOnly && !item.propertyName && ['optional', 'nullable'].includes(item.name.text)) wrappers.add(item.name.text);
        }
        hasFactory ||= named.elements.some(item => !item.isTypeOnly && !item.propertyName && item.name.text === 'createConfigSchema');
      }
      if (provider === 'anyvali' && clause && !clause.isTypeOnly && !clause.name && named && !statement.attributes) {
        if (ts.isNamespaceImport(named)) {
          objectFactories.add(`${named.name.text}.object`);
          wrappers.add(`${named.name.text}.optional`);
          wrappers.add(`${named.name.text}.nullable`);
        } else {
          for (const item of named.elements) {
            const imported = item.propertyName ?? item.name;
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
  const mounted = new Map<ts.Node, boolean>();
  function mount(node: ts.Expression, depth: number): boolean {
    if (depth > 64) throw new Error('Schema package mount is too deep');
    if (ts.isIdentifier(node)) {
      const binding = bindings.get(node.text);
      if (binding) {
        const selected = packages.get(binding.provider)?.get(binding.name);
        if (!selected) throw new Error(`No selected schema for ${node.text}`);
        assertSafeSchemaDocument(selected.document);
        // Only the checked JSON document is inlined. Never load the provider module.
        edits.set(node, `${IMPORTER}(${JSON.stringify(selected.document)})`);
        return true;
      }
      const matches = declarations.filter(decl => ts.isIdentifier(decl.name) && decl.name.text === node.text);
      if (matches.length !== 1 || !matches[0].initializer) return false;
      const cached = mounted.get(matches[0]);
      if (cached !== undefined) return cached;
      mounted.set(matches[0], false);
      const result = mount(matches[0].initializer, depth + 1);
      mounted.set(matches[0], result);
      return result;
    }
    if (!ts.isCallExpression(node) || node.questionDotToken) return false;
    if (isFactory(node.expression, wrappers) && node.arguments.length === 1) {
      return mount(node.arguments[0], depth + 1);
    }
    if (!isFactory(node.expression, objectFactories) || !node.arguments.length || !ts.isObjectLiteralExpression(node.arguments[0])) return false;
    let hasMount = false;
    let explicit = true;
    const keys = new Set<string>();
    for (const prop of node.arguments[0].properties) {
      if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
        explicit = false;
        continue;
      }
      if (keys.has(prop.name.text)) throw new Error('Duplicate service config property');
      keys.add(prop.name.text);
      if (mount(prop.initializer, depth + 1)) hasMount = true;
    }
    // A spread could hide or replace a mount. Unrelated local objects are
    // left to the source validator and the reserved-identifier check below.
    if (hasMount && !explicit) throw new Error('Package config requires explicit service properties');
    return hasMount;
  }
  if (!mount(call.arguments[1], 0)) {
    throw new Error('Expected a static service config with explicit service properties and a named schema package binding');
  }

  // Reject other uses (including calls and static event roots) and name collisions.
  const reserved = (id: string) => bindings.has(id) || id === IMPORTER;
  if (eventBinding && reserved(eventBinding.split('.')[0])) throw new Error('Package data cannot bind EventSchemas');
  function visit(node: ts.Node): void {
    if (edits.has(node)) return;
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
