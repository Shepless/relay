import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { log } from '../utils/Logger';

const run = promisify(execFile);
const DAY = 24 * 60 * 60_000;
const LAST_KEY = 'relay.updates.lastCheck';
const SKIP_KEY = 'relay.updates.skip';

/**
 * Updates for the installed Relay: the newest GitHub release of its (private) repo, read with
 * the gh CLI (already signed in, so no token in Relay). Checked once a day; when a release is
 * newer than this one, Install downloads its .vsix and installs it in place. Never in the dev
 * window (Relay from source).
 */
export function registerUpdateCheck(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.commands.registerCommand('relay.checkForUpdates', () => check(context, true)));
  if (context.extensionMode !== vscode.ExtensionMode.Production) { return; }
  const daily = () => {
    if (!vscode.workspace.getConfiguration('relay').get<boolean>('updates.check', true)) { return; }
    if (Date.now() - (context.globalState.get<number>(LAST_KEY) ?? 0) < DAY) { return; }
    void check(context, false);
  };
  const first = setTimeout(daily, 60_000);
  const timer = setInterval(daily, 60 * 60_000);
  context.subscriptions.push({ dispose: () => { clearTimeout(first); clearInterval(timer); } });
}

/** owner/repo from package.json's repository URL. */
function repoOf(context: vscode.ExtensionContext): string | undefined {
  const url = String(context.extension.packageJSON?.repository?.url ?? '');
  return /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url)?.[1];
}

/** `1.2.10` > `1.2.9`. */
export function newer(a: string, b: string): boolean {
  const pa = a.replace(/^v/, '').split('.').map(Number);
  const pb = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) { return (pa[i] ?? 0) > (pb[i] ?? 0); }
  }
  return false;
}

/** gh: on the PATH, else where Homebrew puts it (VS Code's PATH may not have it). */
async function gh(args: string[]): Promise<string> {
  for (const bin of ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh']) {
    try { return (await run(bin, args, { timeout: 60_000 })).stdout; } catch (e: any) { if (e?.code !== 'ENOENT') { throw e; } }
  }
  throw new Error('the GitHub CLI (gh) is not installed');
}

async function check(context: vscode.ExtensionContext, asked: boolean): Promise<void> {
  const repo = repoOf(context);
  const current = String(context.extension.packageJSON?.version ?? '0.0.0');
  void context.globalState.update(LAST_KEY, Date.now());
  let tag: string;
  try {
    tag = JSON.parse(await gh(['release', 'view', '--repo', repo ?? '', '--json', 'tagName'])).tagName;
  } catch (e: any) {
    log(`updates: could not read the latest release of ${repo}: ${e?.stderr ?? e?.message ?? e}`);
    if (asked) { void vscode.window.showWarningMessage(`Relay: could not check for updates (${String(e?.stderr ?? e?.message ?? e).trim().split('\n')[0]}).`); }
    return;
  }
  if (!newer(tag, current)) {
    if (asked) { void vscode.window.showInformationMessage(`Relay ${current} is the latest version.`); }
    return;
  }
  if (!asked && context.globalState.get<string>(SKIP_KEY) === tag) { return; }
  const pick = await vscode.window.showInformationMessage(`Relay ${tag} is available (you have ${current}).`, 'Install', 'Release Notes', 'Skip This Version');
  if (pick === 'Skip This Version') { void context.globalState.update(SKIP_KEY, tag); return; }
  if (pick === 'Release Notes') { void vscode.env.openExternal(vscode.Uri.parse(`https://github.com/${repo}/releases/tag/${tag}`)); return; }
  if (pick === 'Install') { await install(repo!, tag); }
}

async function install(repo: string, tag: string): Promise<void> {
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-update-'));
  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Installing Relay ${tag}…` }, async () => {
      await gh(['release', 'download', tag, '--repo', repo, '--pattern', '*.vsix', '--dir', dir]);
      const vsix = fs.readdirSync(dir).find(f => f.endsWith('.vsix'));
      if (!vsix) { throw new Error(`release ${tag} has no .vsix`); }
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(nodePath.join(dir, vsix)));
    });
    log(`updates: installed ${tag}`);
    const restart = 'Restart Extensions';
    if (await vscode.window.showInformationMessage(`Relay ${tag} is installed. Restart extensions in this window to use it (running agents stop).`, restart) === restart) {
      await vscode.commands.executeCommand('workbench.action.restartExtensionHost');
    }
  } catch (e: any) {
    void vscode.window.showErrorMessage(`Relay: the update failed: ${String(e?.stderr ?? e?.message ?? e).trim().split('\n')[0]}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
