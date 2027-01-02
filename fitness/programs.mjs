// The one place the fitness gates build a package's TypeScript program. Each package is built once per process, and every
// program (package or fixture overlay) shares one parsed copy of each file on disk.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const programs = new Map();
// Safe to share: every package's tsconfig extends tsconfig.base.json, so a file parses and binds the same in each.
const sourceFiles = new Map();

/**
 * The type-checked program over `packages/<pkg>/tsconfig.json`. With `virtualFiles` (path to code), a program of those
 * in-memory fixtures alone, as if they sat in the package; their imports resolve to the real sources.
 */
export function packageProgram(pkg, virtualFiles = new Map()) {
  if (virtualFiles.size === 0 && programs.has(pkg)) return programs.get(pkg);
  const tsconfigPath = join(ROOT, 'packages', pkg, 'tsconfig.json');
  const config = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(tsconfigPath));
  const options = { ...parsed.options, composite: false, rootDir: undefined, noEmit: true };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => virtualFiles.has(file) || fileExists(file);
  host.readFile = (file) => virtualFiles.get(file) ?? readFile(file);
  host.getSourceFile = (file, version, ...rest) => {
    const content = virtualFiles.get(file);
    if (content !== undefined) return ts.createSourceFile(file, content, version, true);
    const key = typeof version === 'object' ? `${file}\0${version.languageVersion}\0${version.impliedNodeFormat}` : `${file}\0${version}`;
    if (!sourceFiles.has(key)) sourceFiles.set(key, getSourceFile(file, version, ...rest));
    return sourceFiles.get(key);
  };
  const program = ts.createProgram({ rootNames: virtualFiles.size > 0 ? [...virtualFiles.keys()] : parsed.fileNames, options, host });
  if (virtualFiles.size === 0) programs.set(pkg, program);
  return program;
}
