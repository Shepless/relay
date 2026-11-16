import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { log } from '../utils/Logger';
import { relayDir } from '../utils/RelayHome';

/**
 * Relay's built-in team (Lead, Architect, Coder, Reviewer, Tester, Researcher, Writer,
 * Security) and workflows (Feature, Bug fix, Research, Paid run), written to ~/.relay the
 * first time on a machine that has none: from then on they are the user's to edit or delete
 * (never written again over what is there).
 */
export function installBuiltins(extensionUri: vscode.Uri, home = os.homedir()): void {
  // (test runs use agents of their own, on fake runners: the built-ins would start real ones)
  if (process.env.RELAY_TEST_NO_BUILTINS) { return; }
  const resources = vscode.Uri.joinPath(extensionUri, 'resources').fsPath;
  copyOnce(nodePath.join(resources, 'team-defaults'), nodePath.join(relayDir(home), 'agents'), '.agent.md', 'agents');
  copyOnce(nodePath.join(resources, 'workflows'), nodePath.join(relayDir(home), 'workflows'), '.md', 'workflows');
}

/** Copy the built-in files when the folder has none of that kind yet. */
function copyOnce(from: string, to: string, suffix: string, what: string): void {
  try {
    const has = fs.existsSync(to) && fs.readdirSync(to).some(f => f.endsWith(suffix));
    if (has) { return; }
    fs.mkdirSync(to, { recursive: true });
    for (const f of fs.readdirSync(from).filter(n => n.endsWith(suffix))) {
      const target = nodePath.join(to, f);
      if (!fs.existsSync(target)) { fs.copyFileSync(nodePath.join(from, f), target); }
    }
    log(`built-ins: ${what} written to ${to}`);
  } catch (e) {
    log(`built-ins: could not write the built-in ${what}: ${e}`);
  }
}
