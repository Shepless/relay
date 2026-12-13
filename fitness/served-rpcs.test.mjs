// node --test relay-v3/fitness/: every RPC in `RPC_CATALOG` and every view a `ViewSub` can name has a runtime handler in the
// server or the engine, so a procedure or view nobody serves (a phantom the web app would call into the void) cannot return.
// What is served is read, through TypeScript's type checker, from where each process actually registers its handlers: the
// server's `Multiplexer` (`packages/server/src/main.ts`) and the engine's `EngineSession` and `ViewHub`
// (`packages/engine/src/views/session.ts`, given its pipeline procedures in `packages/engine/src/main.ts`).
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The contract as it runs: bundled in memory, so the catalog and view schemas are read from the source of truth. */
async function loadContract() {
  const { outputFiles } = await build({
    absWorkingDir: ROOT,
    entryPoints: ['packages/contract/src/index.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    write: false,
    outfile: 'contract.mjs',
    logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
}

/** A type-checked program over one package's `tsconfig.json`, as `fitness/gates.test.mjs` builds it. */
function packageProgram(pkg) {
  const tsconfigPath = join(ROOT, 'packages', pkg, 'tsconfig.json');
  const config = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(tsconfigPath));
  return ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, composite: false, rootDir: undefined, noEmit: true } });
}

/** Reads the handler keys an expression registers, following the code (spreads, calls, variables) to its object literals. */
class Registrations {
  constructor(program) {
    this.program = program;
    this.checker = program.getTypeChecker();
  }

  sourceFile(relativePath) {
    const file = this.program.getSourceFile(join(ROOT, relativePath));
    assert.ok(file, `missing ${relativePath}`);
    return file;
  }

  /** The first node in a file that matches. */
  find(relativePath, match) {
    let found;
    const visit = (node) => {
      if (found) return;
      if (match(node)) found = node;
      else ts.forEachChild(node, visit);
    };
    visit(this.sourceFile(relativePath));
    assert.ok(found, `no registration site found in ${relativePath}`);
    return found;
  }

  declarationOf(node) {
    let symbol = this.checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  /** The object literal an expression evaluates to, when the code says: a literal, a variable's initializer, or what a called function returns. */
  objectOf(expression) {
    const node = unwrap(expression);
    if (ts.isObjectLiteralExpression(node)) return node;
    if (ts.isIdentifier(node)) {
      const declaration = this.declarationOf(node);
      return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer ? this.objectOf(declaration.initializer) : undefined;
    }
    if (ts.isCallExpression(node)) {
      const returned = returnedExpression(this.declarationOf(node.expression));
      return returned ? this.objectOf(returned) : undefined;
    }
    return undefined;
  }

  /** The initializer of a member of an object literal, looking through its spreads. */
  member(object, name) {
    for (const property of [...object.properties].reverse()) {
      if (ts.isPropertyAssignment(property) && nameOf(property.name) === name) return property.initializer;
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
      if (ts.isSpreadAssignment(property)) {
        const spread = this.objectOf(property.expression);
        const found = spread && this.member(spread, name);
        if (found) return found;
      }
    }
    return undefined;
  }

  /** The keys an expression registers. A spread of a parameter's member is what the caller injects, so it is read at the caller. */
  keysOf(expression) {
    const node = unwrap(expression);
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.flatMap((property) => {
        if (!ts.isSpreadAssignment(property)) return property.name && nameOf(property.name) !== undefined ? [nameOf(property.name)] : [];
        return this.isInjected(property.expression) ? [] : this.keysOf(property.expression);
      });
    }
    if (ts.isConditionalExpression(node)) return [...this.keysOf(node.whenTrue), ...this.keysOf(node.whenFalse)];
    if (ts.isPropertyAccessExpression(node)) {
      const object = this.objectOf(node.expression);
      const member = object && this.member(object, node.name.text);
      if (member) return this.keysOf(member);
    }
    const typed = this.requiredKeys(this.checker.getTypeAtLocation(node));
    if (typed.length > 0) return typed;
    const object = this.objectOf(node);
    return object ? this.keysOf(object) : [];
  }

  /**
   * The keys a type always has. An optional key (a `Partial` handler map, a `ProjectServices` slot) is never counted from a
   * type alone, so a wide declared type cannot pass for handlers; such a value is read from its code instead.
   */
  requiredKeys(type) {
    if (type.isUnion()) return type.types.flatMap((part) => this.requiredKeys(part));
    return this.checker.getPropertiesOfType(type).filter((property) => !(property.flags & ts.SymbolFlags.Optional)).map((property) => property.name);
  }

  isInjected(expression) {
    const node = unwrap(expression);
    if (!ts.isPropertyAccessExpression(node) || !ts.isIdentifier(node.expression)) return false;
    const declaration = this.declarationOf(node.expression);
    return declaration !== undefined && ts.isParameter(declaration);
  }

  /** The string literals a type is a union of, as `SystemViewName` is. */
  literals(type) {
    return (type.isUnion() ? type.types : [type]).filter((part) => part.isStringLiteral()).map((part) => part.value);
  }
}

function unwrap(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) current = current.expression;
  return current;
}

function nameOf(name) {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
}

/** What a function declaration (or a `const` arrow) returns: its expression body, else its last `return`. */
function returnedExpression(declaration) {
  const fn = declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : declaration;
  if (!fn || !(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body) return undefined;
  if (!ts.isBlock(fn.body)) return fn.body;
  const last = [...fn.body.statements].reverse().find(ts.isReturnStatement);
  return last?.expression;
}

const isNew = (className) => (node) => ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === className;

/** What the server answers itself: its `Multiplexer`'s global and project procedures, and its system, project and polled views. */
function serverServed() {
  const server = new Registrations(packageProgram('server'));
  const main = 'packages/server/src/main.ts';
  const options = server.objectOf(server.find(main, isNew('Multiplexer')).arguments[0]);
  const project = server.objectOf(server.member(options, 'project'));
  const readView = server.checker.getTypeAtLocation(server.member(options, 'readView'));
  const [readSignature] = readView.getCallSignatures();
  return {
    rpcs: [...server.keysOf(server.member(options, 'global')), ...server.keysOf(server.member(project, 'rpcs'))],
    views: [
      ...server.literals(server.checker.getTypeOfSymbolAtLocation(readSignature.parameters[0], readSignature.declaration)),
      ...server.keysOf(server.member(project, 'views')),
      ...server.keysOf(server.member(options, 'polled')),
    ],
  };
}

/** What the engine answers: `EngineSession`'s procedures and `ViewHub`'s sources, plus what `main.ts` injects into them. */
function engineServed() {
  const engine = new Registrations(packageProgram('engine'));
  const session = 'packages/engine/src/views/session.ts';
  const handlers = engine.find(session, (node) => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword && node.left.name.text === 'handlers');
  const sources = engine.find(session, isNew('ViewHub')).arguments[1];
  const injected = engine.objectOf(engine.find('packages/engine/src/main.ts', isNew('EngineSession')).arguments[0]);
  const injectedHandlers = engine.member(injected, 'handlers');
  const injectedViews = engine.member(injected, 'views');
  return {
    rpcs: [...engine.keysOf(handlers.right), ...(injectedHandlers ? engine.keysOf(injectedHandlers) : [])],
    views: [...engine.keysOf(sources), ...(injectedViews ? engine.keysOf(injectedViews) : [])],
  };
}

test('every RPC in the catalog and every view a subscription can name is served by the server or the engine', async () => {
  const { RPC_CATALOG, viewSub } = await loadContract();
  const server = serverServed();
  const engine = engineServed();
  const rpcs = new Set([...server.rpcs, ...engine.rpcs]);
  const views = new Set([...server.views, ...engine.views]);
  const catalog = Object.keys(RPC_CATALOG);
  const subscribable = viewSub.shape.view.options.map((option) => option.shape.name.literal);

  // each site is read: the server's own procedures and views, and the engine's own and injected (pipeline) ones
  for (const [site, names, expected] of [
    ['server rpcs', server.rpcs, ['global.server.status', 'integrations.connections', 'preview.status']],
    ['server views', server.views, ['projects', 'preview', 'projectWorkflows', 'server', 'host']],
    ['engine rpcs', engine.rpcs, ['roadmap.get', 'chat.search', 'pipeline.build']],
    ['engine views', engine.views, ['plan', 'chats', 'triggers']],
  ]) assert.deepEqual(expected.filter((name) => !names.includes(name)), [], `${site} should be read from their registration site`);
  // nothing is counted that is not a real procedure or view, so a wide or stray key cannot pass for a handler
  assert.deepEqual([...rpcs].filter((rpc) => !catalog.includes(rpc)), [], 'served keys that are not catalog RPCs');
  assert.deepEqual([...views].filter((view) => !subscribable.includes(view)), [], 'served keys that are not subscribable views');

  assert.deepEqual(catalog.filter((rpc) => !rpcs.has(rpc)), [], 'RPCs nothing serves');
  assert.deepEqual(subscribable.filter((view) => !views.has(view)), [], 'views nothing serves');
});
