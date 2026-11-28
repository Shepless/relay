#!/usr/bin/env node
// Sign a release's app with Relay's own update key (docs/plans/relay-app.md, "Updates from GitHub"): writes
// <file>.sig, the Ed25519 signature in base64. The installed app keeps a download only when this checks out against
// the public half it carries (src/app/main/updater.ts).
//
//   RELAY_UPDATE_KEY="$(…private key, PEM…)" node scripts/sign-update.mjs release-build/Relay-1.0.0-mac-arm64.zip
//
// On GitHub the key is the repository's secret RELAY_UPDATE_KEY; a copy is in the owner's keychain ("Relay update
// signing key").

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';

const [file] = process.argv.slice(2);
const key = process.env.RELAY_UPDATE_KEY;
if (!file || !fs.existsSync(file)) {
  console.error(`✗ Nothing to sign: ${file ?? 'no file given'}`);
  process.exit(1);
}
if (!key?.includes('PRIVATE KEY')) {
  console.error('✗ RELAY_UPDATE_KEY is not set: the release cannot be signed, so the app would not take it.');
  process.exit(1);
}
const signature = crypto.sign(null, fs.readFileSync(file), key).toString('base64');
// (checked against the public half before it is published: a key that does not match is never released)
const pub = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
const shipped = fs.readFileSync(new URL('../src/app/main/updater.ts', import.meta.url), 'utf8');
if (!shipped.includes(pub.trim().split('\n')[1])) {
  console.error('✗ RELAY_UPDATE_KEY is not the key whose public half the app carries (src/app/main/updater.ts).');
  process.exit(1);
}
fs.writeFileSync(`${file}.sig`, `${signature}\n`);
console.log(`✓ ${file}.sig`);
