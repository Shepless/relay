import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import { houseRules, rulesFiles } from './HouseRules';
import { getAgentDefinitions } from '../config/AgentConfig';
import { KnowledgeArea, knowledgeBrief, knowledgeDirs, libraryIndex, listAreas, pinnedIn, refreshContents } from './Knowledge';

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

/** Which agents own each area (they list it in `knowledge:`): the specialists for its subject. */
export function areaOwners(): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const d of getAgentDefinitions().values()) {
    for (const a of d.knowledge ?? []) { owners.set(a, [...owners.get(a) ?? [], d.name]); }
  }
  return owners;
}

/**
 * What an agent is given about knowledge with its instructions: its own areas (in full, or
 * as contents pages when big), then the list of every other folder with its owner, so it
 * can look things up and knows who the specialist for a subject is. '' when there are none.
 */
export function knowledgeFor(def: { knowledge?: string[] } | undefined): string {
  const all = projectAreas();
  const own = areasOf(def);
  return [knowledgeBrief(own), libraryIndex(all, areaOwners(), new Set(own.map(a => a.name)))].filter(Boolean).join('\n\n');
}

/** The areas pinned with #name in a message, and what every agent on it is given about them ('' when none). */
export function pinnedKnowledge(text: string): { areas: KnowledgeArea[]; brief: string } {
  const areas = pinnedIn(text, projectAreas());
  if (!areas.length) { return { areas, brief: '' }; }
  const brief = knowledgeBrief(areas).replace(/^Your knowledge areas:[^\n]*\n/, 'The user pinned these knowledge areas for this work: use them, and say which files you relied on.\n');
  return { areas, brief: `<pinned-knowledge>\n${brief}\n</pinned-knowledge>\n\n` };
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

export interface TeamCheck { text: string; agent?: string; area?: string }

/**
 * What makes routing by description unreliable, for the Team panel: a specialist whose
 * description names none of its subjects (Lead picks agents by their descriptions), an
 * agent listing a folder that does not exist, and folders no agent owns.
 */
export function teamChecks(): TeamCheck[] {
  const areas = new Map(projectAreas().map(a => [a.name, a]));
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3));
  const checks: TeamCheck[] = [];
  const owned = new Set<string>();
  for (const d of getAgentDefinitions().values()) {
    const mine = (d.knowledge ?? []).filter(a => areas.has(a));
    for (const a of (d.knowledge ?? []).filter(x => !areas.has(x))) {
      checks.push({ agent: d.name, text: `${d.name} lists the knowledge folder "${a}", which does not exist.` });
    }
    mine.forEach(a => owned.add(a));
    if (!mine.length) { continue; }
    const desc = words(d.description ?? '');
    const named = mine.filter(a => [...words(`${a} ${areas.get(a)!.title}`)].some(w => desc.has(w)));
    if (!named.length) {
      checks.push({ agent: d.name, text: `${d.name}'s description names none of its subjects (${mine.join(', ')}). Lead chooses who to hand work to by descriptions: name them.` });
    }
  }
  for (const a of areas.values()) {
    if (!owned.has(a.name)) { checks.push({ area: a.name, text: `No agent owns "${a.title}": it is in everyone's folder list, but there is no specialist for it.` }); }
  }
  return checks;
}
