#!/usr/bin/env node
// Compiles the native Landlock helper native/relay-sandbox.c into dist/relay-sandbox (M42/01). Linux only, and only
// when a C compiler is installed: elsewhere it says so and builds nothing, so the rest of the build still runs.
// `node scripts/build-sandbox.mjs` builds it on its own; scripts/build.mjs calls buildSandbox() too.
import { execFile } from 'node:child_process';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'native/relay-sandbox.c');
const FLAGS = [
  '-std=gnu11',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-O2',
  '-U_FORTIFY_SOURCE',
  '-D_FORTIFY_SOURCE=2',
  '-fstack-protector-strong',
  // full RELRO: the GOT is resolved at load and then made read-only
  '-Wl,-z,relro,-z,now',
];
// Fixed folders, so a compiler earlier on PATH is never picked up by accident.
const COMPILER_DIRS = ['/usr/bin', '/usr/local/bin', '/bin'];

/** The first `cc` or `gcc` in the system folders, or null. */
function findCompiler(dirs = COMPILER_DIRS) {
  for (const name of ['cc', 'gcc']) {
    for (const dir of dirs) {
      const path = join(dir, name);
      try {
        accessSync(path, constants.X_OK);
        return path;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * Builds `<outDir>/relay-sandbox`. Resolves to its path, or null when skipped (not Linux, or no compiler).
 * A compile error (any warning, under -Werror) rejects.
 */
export async function buildSandbox(outDir = join(ROOT, 'dist'), options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    console.log('relay-sandbox: skipped (Landlock is Linux only)');
    return null;
  }
  const compiler = findCompiler(options.compilerDirs);
  if (!compiler) {
    console.log('relay-sandbox: skipped (no cc or gcc found)');
    return null;
  }
  mkdirSync(outDir, { recursive: true });
  const output = join(outDir, 'relay-sandbox');
  await promisify(execFile)(compiler, [...FLAGS, '-o', output, SOURCE], { cwd: ROOT });
  return output;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const built = await buildSandbox(process.argv[2]);
  if (built) console.log(`Built ${built}`);
}
