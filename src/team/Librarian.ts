import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { areaSlug, type KnowledgeArea } from './Knowledge';
import { codeRefs } from './KnowledgeHealth';
import { anchorFilesOf, parseRenamedFiles } from './KnowledgeResolver';

const run = promisify(execFile);

/**
 * The Librarian: after a turn, what its changes mean for the knowledge, found without a
 * model so it can run every time: references the turn made stale, whether a note is worth
 * proposing, and big new modules no pack covers. It only reports; nothing is written.
 */

export interface LibrarianInput {
  root: string;
  areas: KnowledgeArea[];
  /** Repo-relative paths modified, added or deleted in the turn. */
  changedFiles: string[];
  renames?: Array<{ from: string; to: string }>;
  diffStat?: Array<{ file: string; added: number; deleted: number }>;
  reviewRounds?: number;
  matchedAreas?: string[];
  ignoredModules?: string[];
}

export interface StaleRef { area: string; file: string; ref: string; kind: 'modified' | 'renamed' | 'deleted'; renamedTo?: string }

export interface LibrarianReport {
  staleRefs: StaleRef[];
  suggestNote: boolean;
  uncoveredModules: Array<{ modulePath: string; addedLines: number; files: string[] }>;
}

const UNCOVERED_LINES = 200;
const NESTED = new Set(['src', 'crates', 'packages', 'apps', 'services', 'internal', 'pkg', 'lib']);
const SKIP = new Set(['test', 'tests', 'docs', 'node_modules', 'out', 'dist', 'target', 'test-fixtures', 'fixtures', '__tests__']);

const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);

async function git(root: string, args: string[]): Promise<string | undefined> {
  try { return (await run('git', ['-C', root, ...args], { timeout: 4000, maxBuffer: 8 << 20 })).stdout; } catch { return undefined; }
}

/** The module a file belongs to (`src/<m>`, `crates/<m>`, else its top folder), or undefined for tests, docs, build output and dot folders. */
export function moduleOf(file: string): string | undefined {
  const parts = norm(file).split('/');
  if (parts.length < 2 || parts[0].startsWith('.') || SKIP.has(parts[0])) { return undefined; }
  if (NESTED.has(parts[0])) {
    if (parts.length < 3 || parts[1].startsWith('.') || SKIP.has(parts[1])) { return undefined; }
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

/** Replace a path cited in Markdown (`from`, `from:12`) with `to`, only where it stands as a whole path. */
export function applyPathRenameInText(markdown: string, from: string, to: string): string {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return markdown.replace(new RegExp(`(^|[\\s\`'"(\\[])${esc}(?=[\\s\`'")\\],;:]|\\.(?![\\w/])|$)`, 'gm'), (_m, pre: string) => `${pre}${to}`);
}

/** A slug without a plural `s`, so a `webview` module and a `webviews` pack are the same subject. */
const slugStem = (slug: string) => slug.length > 3 && slug.endsWith('s') && !slug.endsWith('ss') ? slug.slice(0, -1) : slug;

/**
 * Whether a Knowledge Pack covers a module: the user ignored it, a pack cites a file inside it
 * (`path:line` anchor or `include:`), or a pack's name or title is the module's name (singular
 * or plural). The one rule for the Librarian's nudge and for the Knowledge tab's list, so a pack
 * adopted for a module clears the nudge at once. `anchors`: every area's anchor files, when the
 * caller already has them (reading them opens each pack's files).
 */
export function isModuleCoveredByAreas(modulePath: string, areas: readonly KnowledgeArea[], ignoredModules?: readonly string[], anchors?: readonly string[]): boolean {
  const m = norm(modulePath).replace(/\/+$/, '');
  if (!m) { return false; }
  if ((ignoredModules ?? []).some(i => norm(i).replace(/\/+$/, '') === m)) { return true; }
  const names = new Set([areaSlug(base(m)), areaSlug(m)].map(slugStem));
  if (areas.some(a => names.has(slugStem(areaSlug(a.name))) || (!!a.title && names.has(slugStem(areaSlug(a.title)))))) { return true; }
  return (anchors ?? areas.flatMap(anchorFilesOf)).some(a => a === m || a.startsWith(`${m}/`));
}

/** What the turn's changes mean for the knowledge (see the module comment). */
export async function checkLibrarian(input: LibrarianInput): Promise<LibrarianReport> {
  const { root, areas } = input;
  const isGit = (await git(root, ['rev-parse', '--is-inside-work-tree']))?.trim() === 'true';
  const renames = input.renames ?? (isGit ? parseRenamedFiles(await git(root, ['diff', '-M', '--name-status', 'HEAD']) ?? '') : []);
  const changed = new Set(input.changedFiles.map(norm));
  const renamedTo = new Map(renames.map(r => [norm(r.from), norm(r.to)]));
  renamedTo.forEach((_to, from) => changed.add(from));

  const staleRefs: StaleRef[] = [];
  for (const area of areas) {
    for (const f of area.files) {
      if (!/\.(md|markdown)$/i.test(f.path)) { continue; }
      let text = '';
      try { text = fs.readFileSync(f.path, 'utf8'); } catch { continue; }
      for (const ref of codeRefs(text)) {
        const r = norm(ref);
        const hit = [...changed].find(c => c === r || (!r.includes('/') && base(c) === r));
        if (!hit) { continue; }
        const to = renamedTo.get(hit);
        const kind = to ? 'renamed' : fs.existsSync(nodePath.join(root, hit)) ? 'modified' : 'deleted';
        staleRefs.push({ area: area.name, file: f.rel, ref, kind, ...(to ? { renamedTo: to } : {}) });
      }
    }
  }

  let stat = input.diffStat;
  if (!stat) {
    stat = [];
    if (isGit) {
      for (const line of (await git(root, ['diff', '--numstat', 'HEAD']) ?? '').split(/\r?\n/)) {
        const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
        if (m) { stat.push({ file: norm(m[3]), added: Number(m[1]) || 0, deleted: Number(m[2]) || 0 }); }
      }
      for (const file of (await git(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split(/\r?\n/).filter(Boolean)) {
        let lines = 0;
        try {
          // (only regular files up to 2 MB: a symlink, FIFO or huge binary must never block the host)
          const full = nodePath.join(root, file);
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.size > 2 * 1024 * 1024) { continue; }
          lines = fs.readFileSync(full, 'utf8').split('\n').length;
        } catch { /* unreadable */ }
        stat.push({ file: norm(file), added: lines, deleted: 0 });
      }
    }
  }

  const modules = new Map<string, { addedLines: number; files: string[] }>();
  for (const s of stat) {
    const m = moduleOf(s.file);
    if (!m) { continue; }
    const e = modules.get(m) ?? { addedLines: 0, files: [] };
    e.addedLines += s.added;
    e.files.push(norm(s.file));
    modules.set(m, e);
  }
  const anchors = areas.flatMap(anchorFilesOf);
  const matched = new Set((input.matchedAreas ?? []).map(n => slugStem(areaSlug(n))));
  const uncoveredModules = [...modules.entries()]
    .filter(([m, e]) => e.addedLines >= UNCOVERED_LINES
      && !isModuleCoveredByAreas(m, areas, input.ignoredModules, anchors)
      && !matched.has(slugStem(areaSlug(base(m)))))
    .map(([modulePath, e]) => ({ modulePath, ...e }));

  return { staleRefs, suggestNote: (input.reviewRounds ?? 0) >= 2 && areas.length > 0, uncoveredModules };
}
