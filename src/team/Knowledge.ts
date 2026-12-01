import { inGuarded } from '../runtime/processes/workingFolder';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { unquote, yamlValue } from '../utils/FrontMatter';
import { relayDir } from '../utils/RelayHome';
import { titleOf } from '../shared/knowledgeLabels';
import { projectRelative, recordsRoot } from '../runtime/records';

/**
 * Knowledge areas: what an expert knows, kept apart from its instructions. One folder
 * per area under `.relay/knowledge/` (a project's) or `~/.relay/knowledge/` (shared):
 *
 *   .relay/knowledge/ltx25/
 *     README.md      contents page: front matter (title, description, include) kept,
 *                    the list of files below it written by Relay
 *     architecture.md, training-adapters.md, ...   topic files
 *     notes.md       approved learnings (Keep on a note card)
 *     sources.md     sources used, with the date each was read
 *
 * `include: [docs/ltx25/]` in the README adds folders outside the area (paths relative
 * to the project) without moving them. An agent names its areas: `knowledge: [ltx25]`.
 */

export interface KnowledgeFile {
  path: string;
  /** Path shown to the agent and in the contents page (from the area, or the project for included folders). */
  rel: string;
  /** Its first heading, else its first line: what an agent is told of it in a contents page. */
  heading: string;
  /** Its first markdown heading in plain words, or null when it has none: what its name on a screen starts from (`fileLabels`). */
  title: string | null;
  tokens: number;
}

export interface KnowledgeArea {
  name: string;
  dir: string;
  scope: 'shared' | 'project';
  title: string;
  description?: string;
  include: string[];
  files: KnowledgeFile[];
  tokens: number;
  /** The project an area belongs to (its `include:` paths are relative to it). */
  root?: string;
  /** `review-every: 30d` in its README: how often its topic files should be re-verified. */
  reviewEvery?: string;
  /** `everyone: true` in its README: given in full to every agent (small essentials, e.g. a project overview), owned by none. */
  everyone?: boolean;
  /** `min-effort: high` in its README: the least effort a turn that uses it should run at. */
  minEffort?: string;
  /** `require-review: [Security]` in its README: agents that should review work touching it. */
  requireReview?: string[];
}

/** Areas a whole agent loads in full up to this many tokens; past it, the rest come as contents pages. */
export const FULL_LOAD_TOKENS = 20_000;

const README = 'README.md';
const NOTES = 'notes.md';
const SOURCES = 'sources.md';
const MARK = '<!-- Contents below are kept up to date by Relay -->';
const TEXT = /\.(md|markdown|txt)$/i;

type FileSig = { mtimeMs: number; size: number; ino: number };
const fileCache = new Map<string, { sig: FileSig; file: KnowledgeFile }>();
const readmeCache = new Map<string, { sig: FileSig; meta: Record<string, string> }>();
const listCache = new Map<string, { dirs: Array<[string, number]>; files: Array<[string, FileSig | null]>; areas: KnowledgeArea[] }>();

function statSig(target: string): FileSig | null {
  try {
    const s = fs.statSync(target);
    return { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino };
  } catch {
    return null;
  }
}

function sameSig(a: FileSig | null, b: FileSig | null): boolean {
  if (a === b) { return true; }
  if (!a || !b) { return false; }
  return a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

function dirMtime(dir: string): number {
  try {
    return fs.statSync(dir).mtimeMs;
  } catch {
    return -1;
  }
}

/** Clears cached knowledge area listings (called automatically on writes and folder watch events). */
export function invalidateKnowledgeCache(): void {
  listCache.clear();
}

/** Where areas live: each project's `.relay/knowledge` first (wins on equal names), then the shared one. */
export function knowledgeDirs(workspaceFolders: string[], home = os.homedir()): Array<{ dir: string; scope: KnowledgeArea['scope']; root?: string }> {
  return [
    ...workspaceFolders.map(ws => ({ dir: nodePath.join(recordsRoot(ws), 'knowledge'), scope: 'project' as const, root: ws })),
    { dir: nodePath.join(relayDir(home), 'knowledge'), scope: 'shared' },
  ];
}

/** An area name as a folder name: "LTX 2.5" → "ltx-2-5". */
export function areaSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'area';
}

const estimate = (text: string) => Math.ceil(text.length / 4);

function headingOf(text: string): string {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const h = /^#{1,3}\s+(.+)$/m.exec(body)?.[1];
  return (h ?? body.split('\n').find(l => l.trim()) ?? '').trim().slice(0, 120);
}

function frontMatter(text: string): { meta: Record<string, string>; body: string } {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) { return { meta: {}, body: text }; }
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) { meta[kv[1].toLowerCase()] = unquote(kv[2]); }
  }
  return { meta, body: text.slice(m[0].length) };
}

const list = (v: string | undefined) => (v ? v.replace(/^\[|\]$/g, '').split(',').map(s => s.trim().replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean) : []);

/** Text files under a folder (a few levels deep), sorted. */
function textFiles(dir: string, depth = 3, seenDirs?: Array<[string, number]>): string[] {
  if (seenDirs) { seenDirs.push([dir, dirMtime(dir)]); }
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.sort((a, b) => a.name.localeCompare(b.name)).flatMap(e => {
    const p = nodePath.join(dir, e.name);
    if (e.isDirectory()) { return depth > 0 && !e.name.startsWith('.') ? textFiles(p, depth - 1, seenDirs) : []; }
    return TEXT.test(e.name) ? [p] : [];
  });
}

function readCachedFile(filePath: string, rel: string, seenFiles?: Array<[string, FileSig | null]>): KnowledgeFile {
  const sig = statSig(filePath);
  if (seenFiles) { seenFiles.push([filePath, sig]); }
  const cached = sig ? fileCache.get(filePath) : undefined;
  if (cached && sameSig(cached.sig, sig) && cached.file.rel === rel) {
    return cached.file;
  }
  let text = '';
  try { text = fs.readFileSync(filePath, 'utf8'); } catch { /* unreadable */ }
  const entry: KnowledgeFile = { path: filePath, rel, heading: headingOf(text), title: titleOf(text), tokens: estimate(text) };
  if (sig) {
    if (fileCache.size > 2000) { fileCache.clear(); }
    fileCache.set(filePath, { sig, file: entry });
  }
  return entry;
}

function readCachedReadmeMeta(readmePath: string, seenFiles?: Array<[string, FileSig | null]>): Record<string, string> {
  const sig = statSig(readmePath);
  if (seenFiles) { seenFiles.push([readmePath, sig]); }
  const cached = sig ? readmeCache.get(readmePath) : undefined;
  if (cached && sameSig(cached.sig, sig)) {
    return cached.meta;
  }
  let readme = '';
  try { readme = fs.readFileSync(readmePath, 'utf8'); } catch { /* no README yet */ }
  const { meta } = frontMatter(readme);
  if (sig) {
    if (readmeCache.size > 500) { readmeCache.clear(); }
    readmeCache.set(readmePath, { sig, meta });
  }
  return meta;
}

function readAreaTracked(dir: string, scope: KnowledgeArea['scope'], root: string | undefined, seenDirs?: Array<[string, number]>, seenFiles?: Array<[string, FileSig | null]>): KnowledgeArea {
  const name = nodePath.basename(dir);
  const meta = readCachedReadmeMeta(nodePath.join(dir, README), seenFiles);
  const include = list(meta.include);
  const own = textFiles(dir, 3, seenDirs).filter(p => nodePath.relative(dir, p) !== README).map(p => readCachedFile(p, nodePath.relative(dir, p), seenFiles));
  const extra = include.flatMap(inc => {
    const base = inc.startsWith('~/') ? nodePath.join(os.homedir(), inc.slice(2)) : nodePath.isAbsolute(inc) ? inc : root ? nodePath.join(root, inc) : undefined;
    // (never a walk of a folder macOS guards, Documents or Desktop: it would ask on Relay's behalf. A project inside one reads its own files only)
    if (!base || (inGuarded(base) && !(root && !nodePath.relative(root, base).startsWith('..')))) { return []; }
    const baseStat = fs.existsSync(base) ? fs.statSync(base) : undefined;
    const paths = baseStat?.isFile() ? [base] : textFiles(base, 3, seenDirs);
    return paths.map(p => readCachedFile(p, root ? projectRelative(root, p) : p, seenFiles));
  });
  const files = [...own, ...extra];
  return {
    name, dir, scope, include, root,
    everyone: /^(true|yes|on)$/i.test(meta.everyone ?? '') || undefined,
    reviewEvery: meta['review-every'] || undefined,
    minEffort: meta['min-effort'] || undefined,
    requireReview: list(meta['require-review']).length ? list(meta['require-review']) : undefined,
    title: meta.title || name,
    description: meta.description || undefined,
    files,
    tokens: files.reduce((n, f) => n + f.tokens, 0),
  };
}

/** One area as it is on disk (`root`: the project, for `include:` paths). */
export function readArea(dir: string, scope: KnowledgeArea['scope'], root?: string): KnowledgeArea {
  return readAreaTracked(dir, scope, root);
}

/** Every area: a project's first, then the shared ones not shadowed by a project area of the same name. */
export function listAreas(dirs: ReturnType<typeof knowledgeDirs>): KnowledgeArea[] {
  const key = dirs.map(d => `${d.scope}\0${d.dir}\0${d.root ?? ''}`).join('\x01');
  const cached = listCache.get(key);
  if (cached && cached.dirs.every(([d, mtime]) => dirMtime(d) === mtime) && cached.files.every(([f, sig]) => sameSig(statSig(f), sig))) {
    return cached.areas;
  }
  const seen = new Set<string>();
  const areas: KnowledgeArea[] = [];
  const seenDirs: Array<[string, number]> = [];
  const seenFiles: Array<[string, FileSig | null]> = [];
  for (const { dir, scope, root } of dirs) {
    seenDirs.push([dir, dirMtime(dir)]);
    let names: string[];
    try { names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort(); } catch { continue; }
    for (const n of names) {
      if (seen.has(n)) { continue; }
      seen.add(n);
      areas.push(readAreaTracked(nodePath.join(dir, n), scope, root, seenDirs, seenFiles));
    }
  }
  if (listCache.size > 32) { listCache.clear(); }
  listCache.set(key, { dirs: seenDirs, files: seenFiles, areas });
  return areas;
}

/** A new area: its folder, a README (title and description), and an empty notes file. */
export function createArea(parent: string, title: string, description = '', scope: KnowledgeArea['scope'] = 'project', root?: string): KnowledgeArea {
  const dir = nodePath.join(parent, areaSlug(title));
  fs.mkdirSync(dir, { recursive: true });
  const readme = nodePath.join(dir, README);
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(readme, ['---', `title: ${yamlValue(title)}`, `description: ${yamlValue(description)}`, 'include: []', '---', `# ${title.replace(/\s+/g, ' ').trim()}`, '', description, ''].join('\n'));
  }
  const notes = nodePath.join(dir, NOTES);
  if (!fs.existsSync(notes)) { fs.writeFileSync(notes, `# Notes\n\nLearnings kept from the team's work (each approved by the user).\n`); }
  refreshContents(dir, scope, root);
  invalidateKnowledgeCache();
  return readArea(dir, scope, root);
}

/**
 * Rewrite the README's contents list (below Relay's marker) from the files on disk; what
 * is above the marker (front matter, the user's text) is kept. Writes only on a change.
 */
export function refreshContents(dir: string, scope: KnowledgeArea['scope'] = 'project', root?: string): boolean {
  const path = nodePath.join(dir, README);
  let text = '';
  try { text = fs.readFileSync(path, 'utf8'); } catch { /* none yet */ }
  const area = readArea(dir, scope, root);
  const head = (text.includes(MARK) ? text.slice(0, text.indexOf(MARK)) : text || `# ${area.title}\n`).trimEnd();
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const rows = area.files.map(f => `- \`${f.rel}\`: ${f.heading || '(empty)'} (~${k(f.tokens)} tokens)`);
  const next = `${head}\n\n${MARK}\n\n## Contents\n\n${rows.length ? rows.join('\n') : '_No files yet._'}\n\nAbout ${k(area.tokens)} tokens in all.\n`;
  if (next === text) { return false; }
  fs.writeFileSync(path, next);
  invalidateKnowledgeCache();
  return true;
}

/** Keep an approved note: a dated line in the area's notes file. */
export function appendNote(area: KnowledgeArea, note: string, from: string, now = new Date()): void {
  const path = nodePath.join(area.dir, NOTES);
  if (!fs.existsSync(path)) { fs.writeFileSync(path, '# Notes\n\nLearnings kept from the team\'s work (each approved by the user).\n'); }
  const date = now.toISOString().slice(0, 10);
  const text = note.trim().replace(/\s*\n\s*/g, ' ');
  fs.appendFileSync(path, `\n- ${date}: ${text} _(${from})_\n`);
  invalidateKnowledgeCache();
  refreshContents(area.dir, area.scope, area.root);
}

/**
 * What an agent is given about its areas with its instructions: each area in full while the
 * total stays within `budget` tokens, the others as contents pages (paths to read), and how
 * to propose a note.
 */
export function knowledgeBrief(areas: KnowledgeArea[], budget = FULL_LOAD_TOKENS): string {
  if (!areas.length) { return ''; }
  let used = 0;
  const parts = areas.map(a => {
    const head = `## ${a.title} (area \`${a.name}\`)${a.description ? `\n${a.description}` : ''}`;
    const files = a.files.filter(f => nodePath.basename(f.path) !== SOURCES);
    if (used + a.tokens <= budget) {
      used += a.tokens;
      const texts = files.map(f => {
        let text = '';
        try { text = fs.readFileSync(f.path, 'utf8').trim(); } catch { /* gone */ }
        return text ? `### ${f.rel}\n\n${text}` : '';
      }).filter(Boolean);
      return [head, ...texts].join('\n\n');
    }
    const rows = a.files.map(f => `- ${f.path}: ${f.heading || '(empty)'} (~${f.tokens} tokens)`);
    return `${head}\n\nToo large to include here (~${a.tokens} tokens): read the files you need before answering.\n${rows.join('\n')}`;
  });
  return [
    'Your knowledge areas: reference material for your work. Prefer them to what you remember, and say when they do not cover a question.',
    `When you learn something lasting that belongs in an area (a result, a gotcha, a decision), propose it with the \`propose_note\` tool (area: ${areas.map(a => a.name).join(', ')}). The user approves each note before it is kept.`,
    'When you write knowledge, point to code as path:line and give sources with the date read: that is how stale knowledge is found later.',
    '',
    ...parts,
  ].join('\n');
}

/**
 * The folder list every agent gets: each area not already given to it in full or as a
 * contents page, one line each, with its owners (the specialists to hand its subject to)
 * and where its contents page is. Short, so it scales to many areas.
 */
export function libraryIndex(areas: KnowledgeArea[], owners: Map<string, string[]>, exclude: Set<string>): string {
  const rest = areas.filter(a => !exclude.has(a.name));
  if (!rest.length) { return ''; }
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return [
    'Knowledge folders in this project (one line each). When your work touches a subject, open its README.md (a contents page) and then the files you need.',
    'A folder\'s owner is the specialist for that subject: hand work in that subject to them.',
    ...rest.map(a => `- ${a.name}${owners.get(a.name)?.length ? ` (owner: ${owners.get(a.name)!.join(', ')})` : ''}: ${a.title !== a.name ? `${a.title}. ` : ''}${a.description ?? ''} [${a.files.length} files, ~${k(a.tokens)} tokens] ${nodePath.join(a.dir, 'README.md')}`.replace(/:\s+\[/, ' [')),
  ].join('\n');
}

/** Areas named with #name in a message (by folder name, or by title made into a name). */
export function pinnedIn(text: string, areas: KnowledgeArea[]): KnowledgeArea[] {
  const tags = new Set([...text.matchAll(/(?:^|\s)#([a-z0-9][\w.-]*)/gi)].map(m => m[1].toLowerCase().replace(/\.$/, '')));
  return areas.filter(a => tags.has(a.name.toLowerCase()) || tags.has(areaSlug(a.title)));
}

/** Set or clear a folder's `everyone: true` (its README's front matter; the rest is kept). */
export function setEveryone(dir: string, on: boolean): void {
  const path = nodePath.join(dir, README);
  let text = '';
  try { text = fs.readFileSync(path, 'utf8'); } catch { /* none yet */ }
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const lines = (m?.[1] ?? '').split(/\r?\n/).filter(l => l.trim() && !/^everyone\s*:/i.test(l));
  if (on) { lines.push('everyone: true'); }
  const rest = m ? text.slice(m[0].length) : text;
  fs.writeFileSync(path, `---\n${lines.join('\n')}\n---\n${rest}`);
  invalidateKnowledgeCache();
}
