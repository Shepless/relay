#!/usr/bin/env node
// `node scripts/pack-release.mjs`: packs the built dist/ into release/relay-v<ver>.tar.gz + SHA256SUMS.txt.
// The tarball root holds dist/ and a zero-dependency package.json, so `relay update` and install.sh unpack it identically.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** The release version: RELAY_VERSION (a tag like v1.2.3 is fine), else the root package.json version. */
export function releaseVersion(env = process.env, root = ROOT) {
  const fromEnv = env.RELAY_VERSION?.trim();
  return fromEnv ? fromEnv.replace(/^v/, '') : JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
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
