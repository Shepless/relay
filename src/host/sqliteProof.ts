import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { probeSqlite } from '../runtime/store/sqliteProbe';

/**
 * Phase 0 throwaway (brief, sections 4 and 14): the command that proves `node:sqlite` works inside
 * this extension host, in the folder the store will live in. Removed when phase 1's store lands.
 */
export function registerSqliteProof(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('relay.dev.sqliteProof', async () => {
      const folder = path.join((context.storageUri ?? context.globalStorageUri).fsPath, 'phase0-proof');
      const file = path.join(folder, 'proof.db');
      const facts = [`VS Code ${vscode.version}`, `Node ${process.versions.node}`, `Electron ${process.versions.electron ?? 'n/a'}`];
      let line: string;
      let ok = false;
      try {
        fs.mkdirSync(folder, { recursive: true });
        const result = probeSqlite(file);
        ok = result.journalMode === 'wal' && result.userVersion === 1 && result.rowsRead === 2;
        line = `node:sqlite ${ok ? 'works' : 'gave unexpected results'} in the extension host: SQLite ${result.sqliteVersion}, journal_mode ${result.journalMode}, user_version ${result.userVersion}, rows ${result.rowsRead}. ${facts.join(', ')}.`;
      } catch (error) {
        line = `node:sqlite failed in the extension host: ${error instanceof Error ? error.message : String(error)}. ${facts.join(', ')}.`;
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
      await vscode.env.clipboard.writeText(line);
      const show = ok ? vscode.window.showInformationMessage : vscode.window.showErrorMessage;
      void show(`${line} (Copied to the clipboard.)`);
    }),
  );
}
