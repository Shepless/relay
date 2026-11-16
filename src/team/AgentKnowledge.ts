import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import { houseRules, rulesFiles } from './HouseRules';
import { KnowledgeArea, knowledgeBrief, knowledgeDirs, listAreas, refreshContents } from './Knowledge';

/** The open workspace's knowledge areas (its own first, then the shared ones). */
export function projectAreas(): KnowledgeArea[] {
  return listAreas(knowledgeDirs((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)));
}

/** An agent's areas, in the order its file names them (names not found are left out). */
export function areasOf(def: { knowledge?: string[] } | undefined): KnowledgeArea[] {
  if (!def?.knowledge?.length) { return []; }
  const all = new Map(projectAreas().map(a => [a.name, a]));
  return def.knowledge.flatMap(n => all.get(n) ?? []);
}

/** What an agent is given about its knowledge with its instructions ('' when it has none). */
export function knowledgeFor(def: { knowledge?: string[] } | undefined): string {
  return knowledgeBrief(areasOf(def));
}

/**
 * Keep each area's README contents page up to date as files are added, edited or removed
 * (in this project's areas and the shared ones).
 */
export function watchKnowledge(): vscode.Disposable {
  const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
  const dirs = knowledgeDirs(folders);
  const pending = new Map<string, { scope: 'shared' | 'project'; root?: string }>();
  let timer: NodeJS.Timeout | undefined;
  const subs: vscode.Disposable[] = [];
  for (const { dir, scope, root } of dirs) {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '**/*'));
    const changed = (uri: vscode.Uri) => {
      const rel = nodePath.relative(dir, uri.fsPath);
      const area = rel.split(nodePath.sep)[0];
      if (!area || area.startsWith('..') || rel === nodePath.join(area, 'README.md')) { return; }
      pending.set(nodePath.join(dir, area), { scope, root });
      if (timer) { clearTimeout(timer); }
      timer = setTimeout(() => {
        for (const [areaDir, at] of pending) {
          try { if (fs.existsSync(areaDir)) { refreshContents(areaDir, at.scope, at.root); } } catch { /* removed meanwhile */ }
        }
        pending.clear();
      }, 500);
    };
    subs.push(watcher, watcher.onDidCreate(changed), watcher.onDidChange(changed), watcher.onDidDelete(changed));
  }
  return vscode.Disposable.from(...subs, { dispose: () => { if (timer) { clearTimeout(timer); } } });
}

/** The house rules every agent is given ('' when there are none). */
export function rulesForAgents(): string {
  return houseRules(rulesFiles((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)));
}
