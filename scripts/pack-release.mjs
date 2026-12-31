#!/usr/bin/env node
// `node scripts/pack-release.mjs`: packs the built dist/ into release/relay-v<ver>.tar.gz + SHA256SUMS.txt.
// The tarball root holds dist/ and a zero-dependency package.json, so `relay update` and install.sh unpack it identically.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Everything a release needs to boot and serve its UI. `cli/self-update.ts` and `install.sh` run without this file, so each
 * carries its own copy; `pack-release.test.mjs` holds both to this list.
 */
export const REQUIRED_RELEASE_FILES = ['dist/relay-cli.mjs', 'dist/relay-server.mjs', 'dist/relay-engine.mjs', 'dist/relay-mcp.mjs', 'dist/web/index.html'];

/** Packed into every release but not needed to boot Relay, so installing an older release without it still works. */
const PACKED_PROGRAMS = ['dist/relay-worker.mjs', 'dist/relay-audit-scan.mjs'];

/** The release version: RELAY_VERSION, else the latest git tag (either may carry a `v`), else the root package.json version (e.g. no .git in Docker). */
export function releaseVersion(env = process.env, root = ROOT) {
  const fromEnv = env.RELAY_VERSION?.trim();
  if (fromEnv) return fromEnv.replace(/^v/, '');
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (tag) return tag.replace(/^v/, '');
  } catch {
    // No git or no tags: fall through to package.json.
  }
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
}

/** Ensures built `dist/` stays readable across users even under `umask 077`: dirs and `relay-cli.mjs` are `0755`, other files `0644`. */
export function normalizePermissions(dir, isRoot = true) {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) normalizePermissions(full, false);
    else if (entry.isFile()) chmodSync(full, isRoot && entry.name === 'relay-cli.mjs' ? 0o755 : 0o644);
  }
}

/** Packs `dist` into `out`; returns the tarball path and its SHA-256. */
export function packRelease({ dist, out, version }) {
  for (const file of [...REQUIRED_RELEASE_FILES, ...PACKED_PROGRAMS]) {
    if (!existsSync(join(dist, file.slice('dist/'.length)))) throw new Error(`The release is missing ${file}`);
  }
  const staging = mkdtempSync(join(tmpdir(), 'relay-pack-'));
  try {
    const stagingDist = join(staging, 'dist');
    cpSync(dist, stagingDist, { recursive: true, filter: (src) => !src.endsWith('.map') });
    normalizePermissions(stagingDist);
    const manifest = {
      name: 'relay-v3',
      version,
      private: false,
      type: 'module',
      bin: { relay: './dist/relay-cli.mjs' },
      files: ['dist'],
      engines: { node: '>=22.20' },
    };
    writeFileSync(join(staging, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    mkdirSync(out, { recursive: true });
    const name = `relay-v${version}.tar.gz`;
    const tarball = join(out, name);
    execFileSync('tar', ['-czf', tarball, '-C', staging, 'dist', 'package.json']);
    const sha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex');
    writeFileSync(join(out, 'SHA256SUMS.txt'), `${sha256}  ${name}\n`);
    return { tarball, sha256 };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { tarball, sha256 } = packRelease({ dist: join(ROOT, 'dist'), out: join(ROOT, 'release'), version: releaseVersion() });
  console.log(`Packed ${tarball} (sha256 ${sha256})`);
}
