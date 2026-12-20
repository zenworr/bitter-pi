import assert from 'node:assert/strict';
import { isBuiltin } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import config from '../../tsconfig.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '../..');
const sdk = /\/@earendil-works\/pi-[\w-]+\//;
const hidden = ts.ModifierFlags.Private | ts.ModifierFlags.Protected;
const approved = 'const { runtime } = registry as unknown as { runtime?: ModelRuntime };';

// Honor exports, including pi-ai subpaths. pi-tui has only a legacy main.
function allowed(path, file) {
  if (isBuiltin(path)) return true;
  if (/^\.\.?\//.test(path)) {
    const local = relative(root, resolve(dirname(file), path));
    return !local.startsWith('..') && !local.split('/').includes('node_modules');
  }
  if (!/^(typebox|@earendil-works\/pi-(ai|agent-core|coding-agent|tui))(\/|$)/.test(path)) return false;
  if (path.startsWith('@earendil-works/pi-tui/')) return false;
  try { import.meta.resolve(path); return true; } catch { return false; }
}

function specifier(arg, typeOf) {
  if (ts.isStringLiteralLike(arg)) return arg.text;
  if (ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = specifier(arg.left, typeOf), right = specifier(arg.right, typeOf);
    if (typeof left === 'string' && typeof right === 'string') return left + right;
  }
  return typeOf(arg).value;
}

// One rejected operation per line, checked against the installed declarations.
const probes = [
  ['probe.ts', `import type { ExtensionContext, SessionManager, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { Type } from 'typescript';
declare const ctx: ExtensionContext, manager: SessionManager, model: ModelRuntime;
Reflect.get(ctx.sessionManager, 'getSessionId'); (manager as ExtensionContext['sessionManager']).getSessionId();
const local = { runtime: 1, _persist: 2 };
local._persist; Reflect.get(local, 'runtime'); manager.getSessionId();
import('@earendil-works/pi-ai/oauth');
declare const data: import('@earendil-works/pi-ai').JsonObject, field: string;
data[field]; data._local;`,
    `import '@earendil-works/pi-tui/dist/index.js';
import type { Session } from '@earendil-works/pi-coding-agent/dist/core/session.js';
import('@earendil-works/pi-coding-agent' + '/dist/core/sdk.js');
manager._persist;
const key = '_persist'; manager[key];
ctx.modelRegistry['runtime'];
const { modelRegistry: { runtime } } = ctx;
Reflect.get(ctx.modelRegistry, 'runtime');
Reflect.get(ctx.sessionManager, 'fileEntries');
(ctx.sessionManager as SessionManager).appendSessionInfo('hidden write');
(ctx.modelRegistry as unknown as {runtime: unknown}).runtime;
const alias = manager as any; alias.fileEntries;
model.getCompatibilityRequestConfig;
ctx.sessionManager._persist;
manager['file' + 'Entries'];
const escaped: any = ctx.modelRegistry; escaped.runtime;
const erasure: unknown = ctx.modelRegistry; (erasure as any).runtime;`],
  ['probe.cjs', `/** @type {import('@earendil-works/pi-coding-agent').ExtensionContext} */ let ctx;
require('node:' + 'fs'); const text = 'require("jiti")';`,
    `/** @type {any} */ const c = ctx.modelRegistry; c.runtime;
require('jiti');
require('@earendil-works/pi-coding-agent' + '/dist/index.js');`],
].map(([name, good, bad]) => ({ file: resolve(root, name), text: `${good}\n${bad}`, bad: bad.split('\n') }));

test('production Pi API boundary (one checked parent runtime exception)', () => {
  const { options, fileNames } = ts.parseJsonConfigFileContent({
    compilerOptions: config.compilerOptions, include: ['src', 'extensions'], exclude: ['**/*.d.ts'],
  }, ts.sys, root);
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = file => probes.find(p => p.file === file)?.text ?? read(file);
  const program = ts.createProgram([...fileNames, ...probes.map(p => p.file)], options, host);
  const checker = program.getTypeChecker();
  const typeOf = node => checker.getTypeAtLocation(node);
  const fromPi = symbol => symbol?.declarations?.some(d => sdk.test(d.getSourceFile().fileName));
  const isPi = type => fromPi(type.aliasSymbol) || fromPi(type.symbol) || (type.isUnion() && type.types.every(isPi));
  const internal = d => (ts.getCombinedModifierFlags(d) & hidden) || ts.getJSDocTags(d).some(t => t.tagName.text === 'internal');
  let seams = 0;
  function scan(name) {
    const file = program.getSourceFile(name);
    const errors = new Set();
    let exception;
    function visit(node) {
      function fail() { errors.add(file.getLineAndCharacterOfPosition(node.getStart()).line + 1); }
      function check(receiver, key) {
        if (!receiver) return;
        const type = checker.getNonNullableType(typeOf(receiver));
        if (!isPi(type)) return;
        if (key === undefined) {
          if (node === exception) {
            assert(type.getProperty('runtime')?.declarations?.some(internal), 'Review/remove parentRuntime: SDK changed');
            seams++;
          } else if (!isPi(typeOf(node)) || !checker.isTypeAssignableTo(type, typeOf(node))) fail();
          return;
        }
        const keys = typeof key === 'string' ? [key] : (key.isUnion() ? key.types : [key]).map(t => t.value);
        for (const k of keys) {
          const member = typeof k === 'string' && type.getProperty(k);
          if (!member && type.getStringIndexType()) continue; // SDK dictionaries carry user data
          if (!member || k.startsWith('_') || member.declarations?.some(internal)) fail();
        }
      }
      // Pin the single assertion, not a file or function exemption. Ignore formatting and diagnostic wording.
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'parentRuntime' && name === resolve(root, 'src/agents/runner.ts')) {
        const [read, guard] = node.body?.statements ?? [];
        if (read?.getText().replace(/\s/g, '') === approved.replace(/\s/g, '') &&
            guard && ts.isIfStatement(guard) && ts.isThrowStatement(guard.thenStatement) &&
            guard.expression.getText().replace(/\s/g, '').includes('runtime.resolveModel'))
          exception = read.declarationList.declarations[0].initializer.expression;
      }
      function modulePath(arg, dynamic = false, typeOnly = false) {
        if (!arg) return;
        const path = specifier(arg, typeOf);
        if (typeOnly && !/\bpi-[\w-]+\//.test(path)) return;
        if (typeof path === 'string' ? !allowed(path, name) : !(dynamic && ts.isIdentifier(arg))) fail();
      }
      if (node.moduleSpecifier) modulePath(node.moduleSpecifier, false, node.isTypeOnly || node.importClause?.isTypeOnly);
      if (ts.isImportTypeNode(node)) modulePath(node.argument.literal, false, true);
      if (ts.isExternalModuleReference(node)) modulePath(node.expression);
      if (ts.isCallExpression(node)) {
        const fn = node.expression, [receiver, key] = node.arguments;
        if (fn.kind === ts.SyntaxKind.ImportKeyword || /^(require(\.resolve)?|import\.meta\.resolve)$/.test(fn.getText())) modulePath(receiver);
        else if (typeOf(fn).symbol?.name === 'Require') modulePath(receiver, true); // createRequire also loads resolved local files
        if (/^(Reflect\.(get|set|has|deleteProperty|defineProperty)|Object\.(getOwnProperty|defineProperty))/.test(fn.getText()))
          check(receiver, key && typeOf(key));
      }
      if (ts.isPropertyAccessExpression(node)) check(node.expression, node.name.text);
      if (ts.isElementAccessExpression(node)) check(node.expression, typeOf(node.argumentExpression));
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken)
        check(node.parent, (node.propertyName ?? node.name).text);
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || (ts.isParenthesizedExpression(node) && ts.getJSDocType(node)))
        check(node.expression);
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name) &&
          (typeOf(node.name).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) check(node.initializer);
      node.jsDoc?.forEach(visit);
      ts.forEachChild(node, visit);
    }
    visit(file);
    return [...errors];
  }
  for (const { file, text, bad } of probes)
    assert.deepEqual(scan(file).map(n => text.split('\n')[n - 1]), bad);
  assert.deepEqual(fileNames.flatMap(name => scan(name).map(line => `${relative(root, name)}:${line}`)), []);
  assert.equal(seams, 1, 'Review/remove the parentRuntime exception');
});
