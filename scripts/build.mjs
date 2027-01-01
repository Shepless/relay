#!/usr/bin/env node
// One command builds Relay v3: esbuild bundles the Node programs and Vite builds the web app, into dist/.
// `--node` builds only the Node programs, for checks whose tests run the bundles but never the web app.
import { build as esbuild } from 'esbuild';
import { cpSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePermissions, releaseVersion } from './pack-release.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const AUDIT_WORKER = { 'relay-audit-scan': 'packages/engine/src/architecture/archify-worker.ts' };
const NODE_PROGRAMS = {
  'relay-server': 'packages/server/src/main.ts',
  'relay-engine': 'packages/engine/src/main.ts',
  'relay-mcp': 'packages/engine/src/mcp.ts',
  'relay-migrate-v2-to-v3': 'packages/storage/src/migrator/cli.ts',
  'relay-docker': 'packages/server/src/updater/main.ts',
  'relay-visual-qa': 'packages/engine/src/visual-qa/cli.ts',
  'relay-worker': 'packages/engine/src/worker/main.ts',
};
const CLI_PROGRAM = { 'relay-cli': 'packages/server/src/cli/main.ts' };
const CJS_SHIM_BANNER = "import { createRequire as __relayCreateRequire } from 'node:module'; import { fileURLToPath as __relayFileURLToPath } from 'node:url'; import { dirname as __relayDirname } from 'node:path'; const require = __relayCreateRequire(import.meta.url); const __filename = __relayFileURLToPath(import.meta.url); const __dirname = __relayDirname(__filename);";

const nodeOnly = process.argv.includes('--node');
const started = performance.now();
const version = releaseVersion();
const nodeBuild = (programs, extra = {}) =>
  esbuild({
    absWorkingDir: ROOT,
    entryPoints: Object.entries(programs).map(([out, entry]) => ({ in: entry, out })),
    outdir: DIST,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    define: { __RELAY_BUILD_VERSION__: JSON.stringify(version) },
    logLevel: 'warning',
    ...extra,
  });
// Splitting keeps SQLite out of worker startup. The CLI test builds this same entry in an empty directory.
const buildCli = (outdir = DIST) => nodeBuild(CLI_PROGRAM, {
  outdir, banner: { js: '#!/usr/bin/env node' }, splitting: true, chunkNames: 'relay-cli-[hash]',
});

// Archify reads data files and runs small Go, Rust, Java and C++ analysis programs found relative to its own modules.
// Bundling moves the modules into one file, so the files are copied into a mirror of the package beside the bundle and
// each module resolves them from its mirrored place.
const ARCHIFY = join(ROOT, 'node_modules/archify-repository/archify');
const CODE_ANALYSIS = 'modules/code-analysis';
const ARCHIFY_FILES = [
  'locales',
  `${CODE_ANALYSIS}/package.json`,
  `${CODE_ANALYSIS}/config/defaults.json`,
  `${CODE_ANALYSIS}/import/vendor/sarif-schema-2.1.0.json`,
  ...['ai-task', 'baseline', 'findings', 'module-graph', 'raw-facts'].map((name) => `${CODE_ANALYSIS}/schemas/${name}.schema.json`),
  ...['go/extract.go', 'rust/Cargo.toml', 'rust/Cargo.lock', 'rust/src', 'java/SourceBindings.java', 'cpp/extract.py']
    .map((file) => `${CODE_ANALYSIS}/extract/${file}`),
];
const archifyFiles = (outdir) => ({
  name: 'archify-files',
  setup(build) {
    build.onLoad({ filter: /[\\/]archify-repository[\\/]archify[\\/].*\.mjs$/ }, ({ path }) => {
      const mirrored = `./archify-helpers/${relative(ARCHIFY, path).replaceAll(sep, '/')}`;
      const contents = readFileSync(path, 'utf8')
        .replaceAll('import.meta.url', `new URL('${mirrored}', import.meta.url).href`);
      return { contents, loader: 'js' };
    });
    build.onEnd(() => {
      for (const file of ARCHIFY_FILES) cpSync(join(ARCHIFY, file), join(outdir, 'archify-helpers', file), { recursive: true });
    });
  },
});
const buildAuditWorker = (outdir = DIST) => nodeBuild(AUDIT_WORKER, {
  outdir, banner: { js: CJS_SHIM_BANNER }, plugins: [archifyFiles(outdir)],
});

if (process.argv[2] === '--scan-only') {
  await buildAuditWorker(process.argv[3]);
} else if (process.argv[2] === '--cli-only') {
  await buildCli(process.argv[3]);
} else {
  await Promise.all([
    nodeBuild(NODE_PROGRAMS),
    buildAuditWorker(),
    buildCli(),
    // Loaded only when needed, so a `--node` build skips Vite entirely.
    ...(nodeOnly ? [] : [import('vite').then(({ build: vite }) =>
      vite({ configFile: join(ROOT, 'packages/web/vite.config.ts'), define: { __RELAY_BUILD_VERSION__: JSON.stringify(version) } }))]),
  ]);
  normalizePermissions(DIST);
  const seconds = ((performance.now() - started) / 1000).toFixed(2);
  console.log(`Built ${Object.keys({ ...NODE_PROGRAMS, ...AUDIT_WORKER, ...CLI_PROGRAM }).join(', ')}${nodeOnly ? '' : ' and web'} into dist/ (v${version}) in ${seconds}s`);
}
