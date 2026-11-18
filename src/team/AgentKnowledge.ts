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

/** Areas every agent is given in full (`everyone: true`). */
export function everyoneAreas(all = projectAreas()): KnowledgeArea[] {
  return all.filter(a => a.everyone);
}

/** Which agents own each area (they list it in `knowledge:`): the specialists for its subject. */
export function areaOwners(): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  const shared = new Set(everyoneAreas().map(a => a.name));
  for (const d of getAgentDefinitions().values()) {
    for (const a of (d.knowledge ?? []).filter(x => !shared.has(x))) { owners.set(a, [...owners.get(a) ?? [], d.name]); }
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
  // Its own subjects, plus the essentials every agent gets
  const own = [...everyoneAreas(all), ...areasOf(def).filter(a => !a.everyone)];
  return [knowledgeBrief(own), libraryIndex(all, areaOwners(), new Set(own.map(a => a.name)))].filter(Boolean).join('\n\n');
}

/** The names of the areas `knowledgeFor` gives an agent in full or as contents pages (for the run journal). */
export function knowledgeAreaNames(def: { knowledge?: string[] } | undefined): string[] {
  const all = projectAreas();
  return [...new Set([...everyoneAreas(all), ...areasOf(def).filter(a => !a.everyone)].map(a => a.name))];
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

export interface TeamCheck { text: string; agent?: string; area?: string; info?: boolean }

/** Agents others hand work to: routing to them depends on their descriptions. */
function handedTo(): Set<string> {
  return new Set([...getAgentDefinitions().values()].flatMap(d => d.handoffs));
}

/** Folders an agent owns (its knowledge:, without the everyone folders). */
export function ownedBy(def: { knowledge?: string[] }, all = projectAreas()): KnowledgeArea[] {
  const byName = new Map(all.map(a => [a.name, a]));
  return (def.knowledge ?? []).flatMap(n => byName.get(n) ?? []).filter(a => !a.everyone);
}

/** Whether a description names at least one of the folders' subjects. */
export function namesSubjects(description: string | undefined, areas: KnowledgeArea[]): boolean {
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3));
  const desc = words(description ?? '');
  return areas.some(a => [...words(`${a.name} ${a.title}`)].some(w => desc.has(w)));
}

/** Folders past which an agent is a generalist carrying everything rather than a specialist. */
export const MANY_FOLDERS = 3;

/**
 * What makes routing by description unreliable, for the Team panel: an agent others hand
 * work to that owns folders but whose description names none of them, an agent owning so
 * many folders it is no longer a specialist, folders that do not exist. (A folder
 * no one owns is fine: knowledge packs are resolved for every role.)
 */
export function teamChecks(): TeamCheck[] {
  const all = projectAreas();
  const names = new Set(all.map(a => a.name));
  const routed = handedTo();
  const checks: TeamCheck[] = [];
  for (const d of getAgentDefinitions().values()) {
    for (const a of (d.knowledge ?? []).filter(x => !names.has(x))) {
      checks.push({ agent: d.name, text: `${d.name} lists the knowledge folder "${a}", which does not exist.` });
    }
    const mine = ownedBy(d, all);
    if (mine.length > MANY_FOLDERS) {
      checks.push({ agent: d.name, text: `${d.name} owns ${mine.length} folders: Lead treats it as the specialist for all of them, and they all load at the start of its sessions. A general agent usually owns none (it still sees every folder and can look things up).` });
    } else if (mine.length && routed.has(d.name) && !namesSubjects(d.description, mine)) {
      checks.push({ agent: d.name, text: `${d.name}'s description names none of its subjects (${mine.map(a => a.title).join(', ')}). Lead chooses who to hand work to by descriptions: name them.` });
    }
  }
  return checks;
}
