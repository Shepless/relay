import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { packRelease, releaseVersion, REQUIRED_RELEASE_FILES } from './pack-release.mjs';

const work = mkdtempSync(join(tmpdir(), 'pack-release-test-'));
after(() => rmSync(work, { recursive: true, force: true }));

test('releaseVersion takes RELAY_VERSION, else the latest git tag, else the package.json version', () => {
  const root = mkdtempSync(join(work, 'version-'));
  writeFileSync(join(root, 'package.json'), '{"version":"0.0.1"}');
  assert.equal(releaseVersion({}, root), '0.0.1');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: root });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('tag', 'v4.5.6');
  assert.equal(releaseVersion({}, root), '4.5.6');
  assert.equal(releaseVersion({ RELAY_VERSION: 'v1.2.3' }, root), '1.2.3');
});

test('install.sh and the self-updater require exactly the release files the packer does', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const shell = /for f in (.+); do\n\s+\[ -f "\$1\/dist\/\$f" \]/.exec(read('install.sh'))?.[1];
  assert.deepEqual(shell?.split(' ').map((file) => `dist/${file}`), REQUIRED_RELEASE_FILES);
  const updater = /const RELEASE_FILES = \[(.+)\];/.exec(read('packages/server/src/cli/self-update.ts'))?.[1];
  assert.deepEqual(updater?.split(', ').map((file) => file.slice(1, -1)), REQUIRED_RELEASE_FILES);
});

test('the build takes its version from releaseVersion', () => {
  const build = readFileSync(new URL('./build.mjs', import.meta.url), 'utf8');
  assert.match(build, /import \{[^}]*\breleaseVersion\b[^}]*\} from '\.\/pack-release\.mjs'/);
  assert.match(build, /const version = releaseVersion\(\);/);
});

test('refuses to pack a dist missing a required release file', () => {
  const dist = mkdtempSync(join(work, 'partial-'));
  assert.throws(() => packRelease({ dist, out: join(work, 'refused'), version: '9.9.9' }), /missing dist\/relay-cli\.mjs/);
  assert.equal(existsSync(join(work, 'refused')), false);
});

test('packs a checksummed tarball that runs from a clean directory without node_modules', async () => {
  const dist = join(work, 'dist');
  mkdirSync(join(dist, 'web', 'icons'), { recursive: true });
  for (const file of REQUIRED_RELEASE_FILES) writeFileSync(join(work, file), '');
  writeFileSync(join(dist, 'relay-worker.mjs'), '');
  writeFileSync(join(dist, 'relay-cli.mjs'), "console.log('v9.9.9');\n");
  writeFileSync(join(dist, 'relay-server.mjs'), '');
  writeFileSync(join(dist, 'relay-server.mjs.map'), '{}');
  writeFileSync(join(dist, 'web', 'favicon.svg'), '<svg/>');
  writeFileSync(join(dist, 'web', 'icons', 'favicon-32.png'), 'png');
  for (const file of ['relay-cli.mjs', 'relay-server.mjs', 'web/favicon.svg', 'web/icons/favicon-32.png']) {
    chmodSync(join(dist, file), 0o600);
  }
  chmodSync(join(dist, 'web'), 0o700);
  chmodSync(join(dist, 'web', 'icons'), 0o700);
  const out = join(work, 'release');
  assert.throws(() => packRelease({ dist, out, version: '9.9.9' }), /missing dist\/relay-audit-scan.mjs/);
  execFileSync(process.execPath, ['scripts/build.mjs', '--scan-only', dist]);
  const { tarball, sha256 } = packRelease({ dist, out, version: '9.9.9' });

  const sums = readFileSync(join(out, 'SHA256SUMS.txt'), 'utf8');
  assert.equal(sums, `${createHash('sha256').update(readFileSync(tarball)).digest('hex')}  relay-v9.9.9.tar.gz\n`);
  assert.ok(sums.startsWith(sha256));

  const clean = join(work, 'extracted');
  mkdirSync(clean);
  // -p preserves tarball modes even when the host shell runs with umask 077.
  execFileSync('tar', ['-xpzf', tarball, '-C', clean]);
  assert.equal(existsSync(join(clean, 'node_modules')), false);
  assert.equal(existsSync(join(clean, 'dist', 'relay-server.mjs.map')), false);
  assert.equal(statSync(join(clean, 'dist')).mode & 0o777, 0o755);
  assert.equal(statSync(join(clean, 'dist', 'relay-cli.mjs')).mode & 0o777, 0o755);
  assert.equal(statSync(join(clean, 'dist', 'relay-server.mjs')).mode & 0o777, 0o644);
  assert.equal(statSync(join(clean, 'dist', 'web')).mode & 0o777, 0o755);
  assert.equal(statSync(join(clean, 'dist', 'web', 'favicon.svg')).mode & 0o777, 0o644);
  assert.equal(statSync(join(clean, 'dist', 'web', 'icons')).mode & 0o777, 0o755);
  assert.equal(statSync(join(clean, 'dist', 'web', 'icons', 'favicon-32.png')).mode & 0o777, 0o644);
  const manifest = JSON.parse(readFileSync(join(clean, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.bin, { relay: './dist/relay-cli.mjs' });
  assert.equal(manifest.dependencies, undefined);
  assert.equal(execFileSync('node', [join(clean, 'dist', 'relay-cli.mjs'), '--version'], { encoding: 'utf8' }).trim(), 'v9.9.9');

  const helpers = join(clean, 'dist', 'archify-helpers', 'modules', 'code-analysis');
  const installed = new URL('../node_modules/archify-repository/archify/modules/code-analysis/', import.meta.url);
  for (const file of ['config/defaults.json', 'extract/go/extract.go', 'extract/rust/Cargo.toml', 'extract/rust/Cargo.lock',
    'extract/rust/src/main.rs', 'extract/java/SourceBindings.java', 'extract/cpp/extract.py']) {
    assert.deepEqual(readFileSync(join(helpers, file)), readFileSync(new URL(file, installed)), file);
  }
  // Stands in for the Go toolchain, which not every machine has: it answers only when handed the packed helper.
  const goTool = join(work, 'go-tool.mjs');
  writeFileSync(goTool, `#!${process.execPath}
import { readFileSync } from 'node:fs';
const [command, script] = process.argv.slice(2);
if (command === 'mod') console.log(JSON.stringify({ Module: { Path: 'example.test/app' }, Go: '1.22' }));
else {
  if (script !== ${JSON.stringify(join(helpers, 'extract', 'go', 'extract.go'))} || !readFileSync(script, 'utf8').includes('package main')) process.exit(3);
  const selected = Object.keys(JSON.parse(readFileSync(0, 'utf8')).sources).sort();
  console.log(JSON.stringify({
    version: 'go1.22', build: { goos: 'linux', goarch: 'amd64', tags: [], cgo: false, tests: true, goWork: 'not-loaded', replace: 'not-loaded', releaseTags: [], toolTags: [], toolchain: 'go1.22', goFlags: 'not-loaded', languageVersion: '1.22', moduleParser: 'go-mod-edit-json' }, selected, excluded: [], packages: [], typing: {}, standardLibrary: { mode: 'disabled', packages: [], projectCommands: false, sourceFilesAnalyzed: false },
    functions: [], calls: [], interfaceImplementations: [], parse_errors: [],
    imports: [{ from: 'cmd/api/main.go', specifier: 'example.test/app/internal/store', to: 'internal/store/store.go', resolved: true, line: 3, kind: 'static' }],
  }));
}
`);
  chmodSync(goTool, 0o755);

  const worker = new Worker(join(clean, 'dist', 'relay-audit-scan.mjs'), {
    resourceLimits: { maxOldGenerationSizeMb: 512 }, env: { ...process.env, ARCHIFY_GO: goTool },
  });
  const send = async request => {
    const reply = once(worker, 'message', { signal: AbortSignal.timeout(15000) });
    worker.postMessage(request);
    return (await reply)[0];
  };
  try {
    const layoutReply = await send({
      mode: 'layout',
      ir: {
        schema_version: 2,
        meta: { title: 'Test', locale: 'en' },
        layout: { mode: 'auto' },
        components: [{ id: 'a', type: 'backend', label: 'A' }, { id: 'b', type: 'database', label: 'B' }],
        connections: [{ id: 'a->b', from: 'a', to: 'b', label: '1' }],
      },
    });
    assert.equal(layoutReply.ok, true);
    assert.equal(layoutReply.layout.boxes.length, 2);

    const repo = mkdtempSync(join(work, 'scan-'));
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'lib.ts'), 'export const value = 1;\n');
    writeFileSync(join(repo, 'src', 'main.ts'), 'import { value } from "./lib";\nexport const run = () => value;\n');
    mkdirSync(join(repo, 'cmd', 'api'), { recursive: true });
    mkdirSync(join(repo, 'internal', 'store'), { recursive: true });
    writeFileSync(join(repo, 'go.mod'), 'module example.test/app\n\ngo 1.22\n');
    writeFileSync(join(repo, 'cmd', 'api', 'main.go'), 'package main\n\nimport "example.test/app/internal/store"\n\nfunc main() { store.Open() }\n');
    writeFileSync(join(repo, 'internal', 'store', 'store.go'), 'package store\n\nfunc Open() {}\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'test');
    const pin = git('rev-parse', 'HEAD');

    const scanReply = await send({ mode: 'scan', repoDir: repo, commitSha: pin, owners: [] });
    assert.equal(scanReply.ok, true);
    assert.equal(scanReply.scan.commitSha, pin);
    assert.deepEqual(scanReply.scan.unreadLanguages ?? [], []);
    assert.deepEqual(scanReply.scan.language.split(', ').sort(), ['go', 'ts']);
    const { fileModules, edges } = scanReply.scan.moduleGraph;
    assert.ok(fileModules['src/main.ts']);
    assert.ok(edges.some(edge => edge.from === fileModules['cmd/api/main.go'] && edge.to === fileModules['internal/store/store.go']));
    assert.ok(scanReply.precompiledLayouts['']);
    assert.equal(await send(null), null);
  } finally {
    await worker.terminate();
  }
});
