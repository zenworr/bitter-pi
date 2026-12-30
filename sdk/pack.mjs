import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { rolldown } from 'rolldown';
import ts from 'typescript';

// Release build only. A Git installation needs no lifecycle scripts or local peers.
const stage = mkdtempSync(join(tmpdir(), 'bitter-pack-'));
const pkg = JSON.parse(readFileSync('package.json'));
function emit(path, text) {
  mkdirSync(join(stage, dirname(path)), { recursive: true });
  writeFileSync(join(stage, path), text);
}
function declare(path) {
  const source = readFileSync(path, 'utf8');
  const { outputText, diagnostics } = ts.transpileDeclaration(source, { fileName: path });
  if (diagnostics?.length) throw Error(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  emit(path.replace(/\.ts$/, '.d.ts'), outputText);
  return source;
}

// Pi resolves its own modules through Jiti. Native Node resolves the host's peers.
// A single refreshable module per extension avoids Node's permanent ESM cache on /reload.
async function build(input) {
  const name = basename(input, '.ts');
  // Only local code belongs in a bundle. Never inline or silently add another host dependency.
  const bundle = await rolldown({ input, platform: 'node', external(id) {
    if (id.startsWith('.') || isAbsolute(id)) return false;
    if (isBuiltin(id) || Object.hasOwn(pkg.peerDependencies, id)) return true;
    throw Error(`Unexpected dependency in ${input}: ${id}`);
  } });
  const { output } = await bundle.generate({ format: 'cjs', exports: 'named', codeSplitting: false });
  await bundle.close();
  const [file] = output;
  if (output.length !== 1 || file.type !== 'chunk' || file.dynamicImports.length)
    throw Error(`Expected one complete bundle for ${input}`);
  const peers = file.imports.filter(id => id in pkg.peerDependencies);
  // Keep import.meta.url relative to each extension’s assets and workers.
  const path = `src/${name}/index.cjs`;
  emit(path, `"use strict";\nmodule.exports = (peers, exports = {}, require = id => peers[id] ?? module.require(id)) => {\n${file.code}\nreturn exports;\n};\n`);
  const imports = peers.map((id, i) => `import * as p${i} from '${id}';\n`).join('');
  const args = `{${peers.map((id, i) => `'${id}': p${i}`).join(', ')}}`;
  emit(input, `${imports}import { createRequire } from 'node:module';
const load = createRequire(import.meta.url);
const file = load.resolve('../${path}');
delete load.cache[file];
export default load(file)(${args}).default;
`);
  const exports = file.exports.filter(x => x !== 'default').map(x => `export const ${x} = ext.${x};\n`).join('');
  emit(`extensions/${name}.js`, `${imports}import make from '../${path}';\nconst ext = make(${args});\nexport default ext.default;\n${exports}`);
  const source = declare(`sdk/${name}.ts`);
  emit(`sdk/${name}.js`, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2024, rewriteRelativeImportExtensions: true } }).outputText);
  pkg.exports[`./${name}`] = `./sdk/${name}.js`;
}
try {
  execFileSync('tsc', ['--noEmit'], { stdio: 'inherit' });
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--dry-run', '--json']));
  for (const { path } of pack.files) {
    if (path.endsWith('.ts') && !path.endsWith('.d.ts')) continue;
    mkdirSync(join(stage, dirname(path)), { recursive: true });
    copyFileSync(path, join(stage, path));
  }
  delete pkg.private;
  delete pkg.scripts;
  delete pkg.devDependencies;
  pkg.files.push('sdk');
  pkg.exports = {};
  declare('src/shared/inputs.ts');
  declare('src/archive/types.ts');
  for (const entry of pkg.pi.extensions) await build(entry);
  emit('package.json', JSON.stringify(pkg, null, 2) + '\n');
  execFileSync('npm', ['pack', '--ignore-scripts', stage, ...process.argv.slice(2)], { stdio: 'inherit' });
} finally { rmSync(stage, { recursive: true, force: true }); }
