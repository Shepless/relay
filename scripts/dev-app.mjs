#!/usr/bin/env node
// The development window runs as "Relay", not "Electron" (the owner, 2026-11-26). macOS takes the menu bar's app
// name and the Dock icon from the app bundle that runs, which in development is Electron's own. So a copy of it is
// made once (and again when Electron changes), named Relay with Relay's icon, signed ad hoc, and that is run.
//
//   node scripts/dev-app.mjs   prints the program to run
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const stock = path.dirname(path.dirname(path.dirname(require('electron'))));
const made = path.join(ROOT, 'release-build', 'dev', 'Relay.app');
const program = path.join(made, 'Contents', 'MacOS', 'Electron');
const stamp = path.join(path.dirname(made), 'Relay.app.stamp');
const icon = path.join(ROOT, 'resources', 'app', 'icon.icns');
const want = `${fs.statSync(path.join(stock, 'Contents', 'MacOS', 'Electron')).mtimeMs}:${fs.statSync(icon).mtimeMs}`;

if (process.platform === 'darwin' && (!fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8') !== want)) {
  fs.rmSync(made, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(made), { recursive: true });
  // (ditto keeps the bundle's links and permissions as they are)
  execFileSync('ditto', [stock, made]);
  const plist = path.join(made, 'Contents', 'Info.plist');
  for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
    execFileSync('plutil', ['-replace', key, '-string', 'Relay', plist]);
  }
  fs.copyFileSync(icon, path.join(made, 'Contents', 'Resources', 'electron.icns'));
  // (its contents changed, so its signature is made again, ad hoc, as the packaged app's is)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', made], { stdio: 'ignore' });
  fs.writeFileSync(stamp, want);
}
process.stdout.write(process.platform === 'darwin' ? program : require('electron'));
