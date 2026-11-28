#!/usr/bin/env node
// The development window runs as Relay, never as Electron (the owner, 2026-11-26 and 2026-11-28). macOS takes the
// app's name, its Dock icon and the icon on its notifications from the app bundle that runs, which in development
// is Electron's own; notifications go by the bundle's identifier, so with Electron's they showed Electron's icon.
// So a copy of it is made once (and again when Electron, the icon or this changes) the way electron-builder makes
// the installed app: named Relay, with Relay's icon, identifier, executable and helper processes, signed ad hoc.
// Its identifier is the installed app's plus ".dev", so the two are told apart in Notifications and Activity Monitor.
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
const stamp = path.join(path.dirname(made), 'Relay.app.stamp');
const icon = path.join(ROOT, 'resources', 'app', 'icon.icns');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const ID = `${pkg.build.appId}.dev`;
// (raise it when what is changed below changes, so a copy made before is made again)
const MAKING = 2;
const want = `${MAKING}:${fs.statSync(path.join(stock, 'Contents', 'MacOS', 'Electron')).mtimeMs}:${fs.statSync(icon).mtimeMs}`;

/** The program in the copy: Relay, or Electron in a copy made before it was renamed. */
const program = () => ['Relay', 'Electron'].map((name) => path.join(made, 'Contents', 'MacOS', name)).find((file) => fs.existsSync(file));

/** Whether a development window is running from the copy: it is never replaced under one. */
function running() {
  try {
    execFileSync('pgrep', ['-f', path.join(made, 'Contents', 'MacOS') + '/'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function plist(file, values) {
  for (const [key, value] of Object.entries(values)) {
    execFileSync('plutil', ['-replace', key, '-string', value, file]);
  }
}

function make() {
  const next = `${made}.next`;
  fs.rmSync(next, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(made), { recursive: true });
  // (ditto keeps the bundle's links and permissions as they are)
  execFileSync('ditto', [stock, next]);
  const contents = path.join(next, 'Contents');
  // The app: its name, executable, identifier, icon and copyright, as the installed app has them
  fs.renameSync(path.join(contents, 'MacOS', 'Electron'), path.join(contents, 'MacOS', 'Relay'));
  fs.rmSync(path.join(contents, 'Resources', 'electron.icns'));
  fs.copyFileSync(icon, path.join(contents, 'Resources', 'icon.icns'));
  plist(path.join(contents, 'Info.plist'), {
    CFBundleName: 'Relay',
    CFBundleDisplayName: 'Relay',
    CFBundleExecutable: 'Relay',
    CFBundleIdentifier: ID,
    CFBundleIconFile: 'icon.icns',
    NSHumanReadableCopyright: `Copyright © ${new Date().getFullYear()} Relay`,
  });
  // Its helper processes (what Activity Monitor lists): "Relay Helper (Renderer)", not "Electron Helper (Renderer)"
  const frameworks = path.join(contents, 'Frameworks');
  for (const suffix of ['', ' (GPU)', ' (Plugin)', ' (Renderer)']) {
    const helper = path.join(frameworks, `Electron Helper${suffix}.app`);
    if (!fs.existsSync(helper)) {
      continue;
    }
    fs.renameSync(path.join(helper, 'Contents', 'MacOS', `Electron Helper${suffix}`), path.join(helper, 'Contents', 'MacOS', `Relay Helper${suffix}`));
    plist(path.join(helper, 'Contents', 'Info.plist'), {
      CFBundleName: `Relay Helper${suffix}`,
      CFBundleDisplayName: `Relay Helper${suffix}`,
      CFBundleExecutable: `Relay Helper${suffix}`,
      CFBundleIdentifier: `${ID}.helper${suffix.replace(/[^A-Za-z]/g, '') ? `.${suffix.replace(/[^A-Za-z]/g, '')}` : ''}`,
    });
    fs.renameSync(helper, path.join(frameworks, `Relay Helper${suffix}.app`));
  }
  // (its contents changed, so its signature is made again, ad hoc, as the installed app's is)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', next], { stdio: 'ignore' });
  fs.rmSync(made, { recursive: true, force: true });
  fs.renameSync(next, made);
  fs.writeFileSync(stamp, want);
}

if (process.platform === 'darwin' && (!fs.existsSync(stamp) || fs.readFileSync(stamp, 'utf8') !== want || !program()) && !running()) {
  make();
}
process.stdout.write(process.platform === 'darwin' ? program() : require('electron'));
