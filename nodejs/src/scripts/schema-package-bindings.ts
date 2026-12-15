import ts from 'typescript';
import { assertSafeSchemaDocument } from '../interfaces/schema-safety.js';
import type { SchemaPackages } from './schema-packages.js';

const IMPORTER = '__bsbImportConfigDocument';

// Match the call to an imported value, independent of the local AnyVali alias.
function isObjectFactory(callee: ts.Expression, factories: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(callee)) return factories.has(callee.text);
  return ts.isPropertyAccessExpression(callee) && !callee.questionDotToken
    && ts.isIdentifier(callee.expression) && callee.name.text === 'object'
    && factories.has(`${callee.expression.text}.object`);
}

// Resolve only an inline object call or a single top-level const holding that call.
function serviceProperty(
  argument: ts.Expression, file: ts.SourceFile, key: string, factories: ReadonlySet<string>,
): ts.Identifier {
  let expression: ts.Expression | undefined = argument;
  if (ts.isIdentifier(argument)) {
    const declarations = file.statements.filter(ts.isVariableStatement)
      .filter(statement => statement.declarationList.flags & ts.NodeFlags.Const)
      .flatMap(statement => [...statement.declarationList.declarations])
      .filter(decl => ts.isIdentifier(decl.name) && decl.name.text === argument.text);
    expression = declarations.length === 1 ? declarations[0].initializer : undefined;
  }
  const call = expression && ts.isCallExpression(expression) ? expression : undefined;
  if (!call || call.questionDotToken || !isObjectFactory(call.expression, factories)
    || !call.arguments.length || !ts.isObjectLiteralExpression(call.arguments[0])) {
    throw new Error('Expected a static service config using bsb.object or the AnyVali object import');
  }
  let binding: ts.Identifier | undefined;
  for (const prop of call.arguments[0].properties) {
    if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
      throw new Error('Package config requires explicit service properties');
    }
    if (prop.name.text !== key) continue;
    if (binding || !ts.isIdentifier(prop.initializer)) throw new Error(`Expected one named binding for ${key}`);
    binding = prop.initializer;
  }
  if (!binding) throw new Error(`Missing service config property ${key}`);
  return binding;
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
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const provider = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      const named = clause?.namedBindings;
      if (provider === base && !clause?.isTypeOnly && named && ts.isNamedImports(named)) {
        if (named.elements.some(item => !item.isTypeOnly && !item.propertyName && item.name.text === 'bsb')) {
          objectFactories.add('bsb.object');
        }
        hasFactory ||= named.elements.some(item => !item.isTypeOnly && !item.propertyName && item.name.text === 'createConfigSchema');
      }
      if (provider === 'anyvali' && clause && !clause.isTypeOnly && !clause.name && named && !statement.attributes) {
        if (ts.isNamespaceImport(named)) {
          objectFactories.add(`${named.name.text}.object`);
        } else {
          for (const item of named.elements) {
            const imported = item.propertyName ?? item.name;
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
  const argument = call.arguments[1];
  const direct = ts.isIdentifier(argument) && bindings.has(argument.text);
  const schema = direct ? argument : serviceProperty(argument, file, 'betterportal', objectFactories);
  const binding = bindings.get(schema.text);
  const selected = binding && packages.get(binding.provider)?.get(binding.name);
  if (!binding || !selected) throw new Error(`No selected schema for ${schema.text}`);
  const expectedProperty = direct ? undefined : 'betterportal';
  if (selected.serviceProperty !== expectedProperty) {
    throw new Error('Schema package does not match the declared service config property');
  }
  assertSafeSchemaDocument(selected.document);

  // Only JSON values are substituted. Never splice provider names or source into code.
  const edits = new Map<ts.Node, string>();
  for (const statement of imports) edits.set(statement, '');
  edits.set(schema, `${IMPORTER}(${JSON.stringify(selected.document)})`);
  let hasOverrides = false;
  for (const prop of metadata.properties) {
    if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) {
      throw new Error('Package config requires explicit metadata properties');
    }
    if (prop.name.text !== 'envOverridePaths') continue;
    const paths = selected.envOverridePaths;
    const ref = ts.isIdentifier(prop.initializer) && bindings.get(prop.initializer.text);
    if (hasOverrides || !paths || !ref || ref.provider !== binding.provider || ref.name !== paths.name) {
      throw new Error('Expected the matching named envOverridePaths export');
    }
    hasOverrides = true;
    edits.set(prop.initializer, JSON.stringify(paths.paths));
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
