import * as vscode from 'vscode';
import * as fs from 'node:fs';

let names: string[] | undefined;

/** Every codicon name Relay ships (from resources/codicons/codicon.css), read once. */
export function codiconNames(extensionUri: vscode.Uri): string[] {
  return names ??= (() => {
    try {
      const css = fs.readFileSync(vscode.Uri.joinPath(extensionUri, 'resources', 'codicons', 'codicon.css').fsPath, 'utf8');
      return [...new Set([...css.matchAll(/\.codicon-([a-z0-9-]+):before/g)].map(m => m[1]))].sort();
    } catch { return []; }
  })();
}
