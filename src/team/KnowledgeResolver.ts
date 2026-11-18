import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { FULL_LOAD_TOKENS, areaSlug, knowledgeDirs, listAreas, pinnedIn, type KnowledgeArea } from './Knowledge';
import { codeRefs } from './KnowledgeHealth';
import { listRunReceipts, receiptLine, type RunReceipt } from '../roadmap/Receipts';

const run = promisify(execFile);

/**
 * Knowledge Pack resolver: which knowledge areas a task needs, found without a model and
 * without knowing the language. Four layers, cheapest first:
 *
 * 1. `everyone` areas; `#name` pins; areas chosen from the menu; files the task names that
 *    a pack points to (`code-ref`).
 * 2. The editor's language servers (`lsp`): symbols of the candidate files whose definitions
 *    or references land on a pack's files. Optional, time-boxed.
 * 3. Git history (`co-change`): files committed together with a pack's files.
 * 4. A word and identifier index of the packs, cached by mtime (`index`), and the identifiers
 *    a diff adds or removes (`diff`).
 *
 * Plus recall: up to three run receipts (`.relay/reports/*-receipt-*.md`) whose files overlap
 * the task's files or the matched packs' files, as one line each, so an agent knows what
 * recent runs did there (from evidence, not from an unreviewed memory).
 */

export type MatchReason = 'everyone' | 'pinned' | 'menu' | 'code-ref' | 'lsp' | 'co-change' | 'index' | 'diff';

export interface ResolvedPack { area: KnowledgeArea; reasons: MatchReason[]; matchedSignals: string[]; score: number }

export interface KnowledgeResolution {
  packs: ResolvedPack[]; everyone: KnowledgeArea[]; minEffort?: string; requiredReviewers: string[]; menu: string;
  /** Recent run receipts on the task's files, one line each (at most `MAX_RECALL`). */
  recall?: Array<{ key: string; line: string }>;
}

export interface LspBridge {
  /** Of `anchorFiles` (repo-relative), those linked by symbols to `candidateFiles`. */
  findLinkedFiles?(root: string, candidateFiles: string[], anchorFiles: Set<string>, timeoutMs?: number): Promise<string[]>;
}

export interface ResolveKnowledgeInput {
  root?: string;
  areas?: KnowledgeArea[];
  taskText?: string;
  explicitAreas?: string[];
  candidateFiles?: string[];
  diffText?: string;
  lsp?: LspBridge;
  maxAutoPacks?: number;
  /** Receipts to recall from (default: the root's `.relay/reports`); `[]` turns recall off. */
  receipts?: readonly RunReceipt[];
}

const LSP_TIMEOUT = 400;
const GIT_TIMEOUT = 4000;
const BULK = 25;
const AUTO: MatchReason[] = ['code-ref', 'lsp', 'co-change', 'diff', 'index'];
const WEIGHT: Record<MatchReason, number> = { everyone: 0, pinned: 100, menu: 90, 'code-ref': 50, lsp: 40, 'co-change': 30, diff: 20, index: 10 };
const EFFORT = ['low', 'medium', 'high', 'xhigh', 'max'];
const SKIP_DIRS = new Set(['node_modules', 'out', 'dist', 'target', 'build', 'bin', 'obj']);
const MAX_RECALL = 3;

const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/:\d+$/, '');
const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);

function read(path: string): string {
  try { return fs.readFileSync(path, 'utf8'); } catch { return ''; }
}

function walk(dir: string, depth = 4, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (out.length > 2000) { break; }
    const p = nodePath.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0 && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) { walk(p, depth - 1, out); }
    } else { out.push(p); }
  }
  return out;
}

/** Repo-relative paths a pack points to: code references in its files, and the files in its `include:` folders. */
export function anchorFilesOf(area: KnowledgeArea): string[] {
  const out = new Set<string>();
  for (const f of area.files) {
    if (!/\.(md|markdown|txt)$/i.test(f.path)) { continue; }
    for (const r of codeRefs(read(f.path))) { out.add(norm(r)); }
  }
  for (const inc of area.include) {
    const abs = nodePath.isAbsolute(inc) ? inc : area.root ? nodePath.join(area.root, inc) : undefined;
    if (!abs) { continue; }
    let files: string[] = [];
    try { files = fs.statSync(abs).isFile() ? [abs] : walk(abs); } catch { /* gone */ }
    for (const p of files) {
      const rel = area.root ? nodePath.relative(area.root, p) : p;
      out.add(norm(rel.startsWith('..') ? p : rel));
    }
  }
  return [...out];
}

/** One line per pack (not `everyone` ones), for a lead or stage prompt to choose from; '' when none. */
export function knowledgeMenu(areas: KnowledgeArea[]): string {
  return areas.filter(a => !a.everyone).map(a => `- ${a.name} — ${a.title}${a.description ? `: ${a.description}` : ''}`).join('\n');
}

/** File paths a text or diff names: code references and `+++ b/` / `--- a/` headers. */
function pathsIn(text: string | undefined): string[] {
  if (!text) { return []; }
  const out = new Set(codeRefs(text).map(norm));
  for (const m of text.matchAll(/^(?:\+\+\+ b|--- a)\/(\S.*?)\s*$/gm)) { out.add(norm(m[1])); }
  return [...out];
}

/** Renames in `git diff -M --name-status` output (`R087\told\tnew`) or a diff (`rename from` / `rename to`). */
export function parseRenamedFiles(text: string): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = [];
  for (const m of text.matchAll(/^R\d*\t([^\t\n]+)\t([^\t\n]+)$/gm)) { out.push({ from: norm(m[1]), to: norm(m[2].trim()) }); }
  for (const m of text.matchAll(/^rename from (.+)\r?\nrename to (.+)$/gm)) { out.push({ from: norm(m[1].trim()), to: norm(m[2].trim()) }); }
  return out;
}

// ---- Layer 3: git co-change -------------------------------------------------

const historyCache = new Map<string, string[][]>();

async function git(root: string, args: string[]): Promise<string> {
  try { return (await run('git', ['-C', root, ...args], { timeout: GIT_TIMEOUT, maxBuffer: 8 << 20 })).stdout; } catch { return ''; }
}

/** The last 80 commits' file lists, bulk commits (more than 25 files) left out; cached per HEAD. */
export async function commitHistory(root: string): Promise<string[][]> {
  const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
  if (!head) { return []; }
  const key = `${root}\0${head}`;
  const cached = historyCache.get(key);
  if (cached) { return cached; }
  const log = await git(root, ['log', '-n', '80', '--name-only', '--pretty=format:---']);
  const commits = log.split(/^---$/m).map(c => c.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(norm)).filter(c => c.length && c.length <= BULK);
  historyCache.set(key, commits);
  return commits;
}

// ---- Layer 4: word and identifier index --------------------------------------

const STOP = new Set(('the and for with that this from into when then than have will would should could there their them they what which while where your about after before other these those only also just more most some such each every over under used uses using make made does done like need needs file files code read write see note notes area areas knowledge contents page tokens title description include true false null none todo test tests work works line lines here more first last same both very much many').split(' '));
const IDENT = /\b(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[A-Za-z][a-z0-9]*(?:_[A-Za-z0-9]+)+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)\b/g;

interface FileIndex { mtimeMs: number; terms: Set<string>; idents: Set<string> }
const indexCache = new Map<string, FileIndex>();

/** Identifiers (camelCase, PascalCase, snake_case, kebab-case, SCREAMING_CASE) in a text. */
function identsIn(text: string): string[] {
  return [...text.matchAll(IDENT)].map(m => m[0]).filter(w => w.length >= 3);
}

function wordsIn(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).filter(w => !STOP.has(w));
}

function indexFile(path: string): FileIndex {
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(path).mtimeMs; } catch { /* gone */ }
  const hit = indexCache.get(path);
  if (hit && hit.mtimeMs === mtimeMs) { return hit; }
  const text = read(path).replace(/^---\r?\n[\s\S]*?\r?\n---/, '');
  const headings = [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map(m => m[1]).join(' ');
  const ticked = [...text.matchAll(/`([^`\n]+)`/g)].map(m => m[1]);
  const idents = new Set([...ticked.flatMap(t => t.match(/[A-Za-z_][\w-]*[A-Za-z0-9]/g) ?? []).filter(w => w.length >= 3), ...identsIn(text)]);
  const entry = { mtimeMs, terms: new Set([...wordsIn(headings), ...[...idents].map(i => i.toLowerCase())]), idents };
  indexCache.set(path, entry);
  return entry;
}

/** A pack's index: its title, description and files. */
function packIndex(area: KnowledgeArea): { terms: Set<string>; idents: Set<string> } {
  const terms = new Set(wordsIn(`${area.title} ${area.description ?? ''}`));
  const idents = new Set<string>();
  const readme = nodePath.join(area.dir, 'README.md');
  for (const p of [readme, ...area.files.map(f => f.path)]) {
    if (!/\.(md|markdown)$/i.test(p)) { continue; }
    const f = indexFile(p);
    f.terms.forEach(t => terms.add(t));
    f.idents.forEach(i => idents.add(i));
  }
  return { terms, idents };
}

/** Why a text matches a pack's index, or undefined. */
function indexHits(area: KnowledgeArea, text: string, idx: { terms: Set<string>; idents: Set<string> }): string[] | undefined {
  const words = new Set(text.toLowerCase().split(/[^a-z0-9_-]+/).filter(Boolean));
  const names = [area.name.toLowerCase(), areaSlug(area.title)];
  const named = names.find(n => n.length >= 3 && (words.has(n) || new RegExp(`(?:^|[^a-z0-9])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`).test(text.toLowerCase())));
  if (named) { return [`name:${named}`]; }
  const exact = identsIn(text).concat(text.match(/[A-Za-z_]\w{4,}/g) ?? []).find(w => w.length >= 5 && idx.idents.has(w) && /[A-Z_]|[a-z][A-Z]/.test(w));
  if (exact) { return [`ident:${exact}`]; }
  const hits = [...new Set(wordsIn(text).concat(identsIn(text).map(i => i.toLowerCase())))].filter(w => idx.terms.has(w));
  return hits.length >= 2 ? hits.slice(0, 5).map(h => `term:${h}`) : undefined;
}

// ---- Layer 2: the editor's language servers --------------------------------

function timeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), new Promise<T>(resolve => setTimeout(() => resolve(fallback), ms).unref?.())]);
}

/** Through VS Code's symbol, definition and reference providers; gives nothing (never fails) without them. */
export const defaultVsCodeLspBridge: LspBridge = {
  async findLinkedFiles(root, candidateFiles, anchorFiles, timeoutMs = LSP_TIMEOUT) {
    let vscode: typeof import('vscode');
    try { vscode = await import('vscode'); } catch { return []; }
    const exec = <T>(cmd: string, ...args: unknown[]) => timeout(Promise.resolve(vscode.commands.executeCommand<T>(cmd, ...args)), timeoutMs, undefined);
    const files = candidateFiles.map(f => nodePath.isAbsolute(f) ? f : nodePath.join(root, f)).filter(f => fs.existsSync(f)).slice(0, 5);
    const spots: Array<{ uri: import('vscode').Uri; pos: import('vscode').Position }> = [];
    for (const f of files) {
      const uri = vscode.Uri.file(f);
      const symbols = await exec<any[]>('vscode.executeDocumentSymbolProvider', uri) ?? [];
      for (const s of symbols) {
        const pos = s?.selectionRange?.start ?? s?.location?.range?.start;
        if (pos && spots.length < 12) { spots.push({ uri, pos }); }
      }
    }
    const found = new Set<string>();
    await Promise.all(spots.flatMap(({ uri, pos }) => ['vscode.executeDefinitionProvider', 'vscode.executeReferenceProvider'].map(async cmd => {
      for (const loc of await exec<any[]>(cmd, uri, pos) ?? []) {
        const target = loc?.targetUri ?? loc?.uri;
        if (!target?.fsPath) { continue; }
        const rel = norm(nodePath.relative(root, target.fsPath));
        if (anchorFiles.has(rel)) { found.add(rel); }
      }
    })));
    return [...found];
  },
};

// ---- The resolver -------------------------------------------------------------

/** Git and pull-request chores. */
const GIT_OPS = /\b(commit|commits|push|pull request|pr|branch|merge|rebase|cherry-pick|stash|gitignore|stage)\b/i;
/** Work that needs the project's knowledge, even when it ends in a commit. ("add" alone is a chore: "add to .gitignore".) */
const CODE_WORK = /\b(implement|build|fix|bug|refactor|design|architect|write|add (a |the |new )?(feature|test)s?|review|audit|security|investigate|research|test suite|unit tests?|e2e|edit|change|modify|remove|delete|skip|bypass|allow|disable|enable|broken|doesn't|does not|fails?|failing|failed|error|crash|hang|conflict|resolve|why|how|explain)\b/i;
/** A source file named bare ("PermissionHandler.ts"): code work, not a chore. (The extension must end the name, a sentence's full stop aside: `foo.js.LICENSE.txt` is a text file.) */
const SOURCE_FILE = /\b[\w.-]+\.(?:ts|tsx|js|mjs|cjs|py|rs|go|cs|java|kt|rb|cpp|c|h|zig|sql|css|html|json|toml|ya?ml|sh)(?![\w-]|\.[\w-])/i;
/** A code identifier (camelCase, PascalCase, snake_case): code work, not a chore. */
const CODE_IDENT = /\b(?:[a-z]+[A-Z]\w*|[A-Z][a-z0-9]+[A-Z]\w*|[A-Za-z0-9]+_[A-Za-z0-9_]+)\b/;

/**
 * A short git or pull-request chore ("commit and push, then open a PR"): it names no code
 * file and asks for no code work, so no pack is matched by its words. Matching would cost a
 * `git log`, inject thousands of tokens of packs the chore never reads, and raise the turn's
 * effort to the packs' `min-effort`.
 */
export function isOperationalGitPrompt(taskText: string | undefined): boolean {
  const t = taskText?.trim();
  if (!t || t.length > 240) { return false; }
  if (/(?:^|\s)#[a-z0-9][a-z0-9_-]*/i.test(t)) { return false; }
  if (pathsIn(t).some(p => p !== '.gitignore' && !p.startsWith('.relay/'))) { return false; }
  if (SOURCE_FILE.test(t)) { return false; }
  if (CODE_IDENT.test(t)) { return false; }
  return GIT_OPS.test(t) && !CODE_WORK.test(t);
}

/** The packs a task needs, with why, capped, and what they ask for (effort, reviewers). */
export async function resolveKnowledge(input: ResolveKnowledgeInput): Promise<KnowledgeResolution> {
  const root = input.root;
  const areas = input.areas ?? (root ? listAreas(knowledgeDirs([root])) : []);
  const everyone = areas.filter(a => a.everyone);
  const packs = areas.filter(a => !a.everyone);
  const found = new Map<string, ResolvedPack>();
  const add = (area: KnowledgeArea, reason: MatchReason, signals: string[]) => {
    const p = found.get(area.name) ?? { area, reasons: [], matchedSignals: [], score: 0 };
    if (!p.reasons.includes(reason)) { p.reasons.push(reason); p.score += WEIGHT[reason]; }
    for (const s of signals) { if (!p.matchedSignals.includes(s)) { p.matchedSignals.push(s); p.score += 1; } }
    found.set(area.name, p);
  };

  // Layer 1
  for (const a of pinnedIn(input.taskText ?? '', packs)) { add(a, 'pinned', [`#${a.name}`]); }
  const chosen = new Set((input.explicitAreas ?? []).map(n => n.toLowerCase()));
  for (const a of packs) { if (chosen.has(a.name.toLowerCase()) || chosen.has(areaSlug(a.title))) { add(a, 'menu', [a.name]); } }
  // A git or PR chore with nothing pinned: no automatic packs, no git history, no effort floor from them.
  // Not when its words match a pack that asks for a reviewer (an in-memory index, no git): a chore
  // must never be a way around `require-review:`
  const reviewMatch = () => packs.some(a => a.requireReview?.length && indexHits(a, input.taskText ?? '', packIndex(a)));
  if (!input.candidateFiles?.length && !input.diffText && found.size === 0 && isOperationalGitPrompt(input.taskText) && !reviewMatch()) {
    const efforts = everyone.map(a => a.minEffort?.toLowerCase()).filter((e): e is string => !!e && EFFORT.includes(e));
    const minEffort = efforts.sort((x, y) => EFFORT.indexOf(y) - EFFORT.indexOf(x))[0];
    return { packs: [], everyone, minEffort, requiredReviewers: [], menu: knowledgeMenu(areas), recall: [] };
  }

  const renames = parseRenamedFiles(input.diffText ?? '');
  const signalFiles = [...new Set([...(input.candidateFiles ?? []).map(f => norm(root && nodePath.isAbsolute(f) ? nodePath.relative(root, f) : f)), ...pathsIn(input.taskText), ...pathsIn(input.diffText)])];
  for (const r of renames) { if (signalFiles.includes(r.to) && !signalFiles.includes(r.from)) { signalFiles.push(r.from); } }
  const anchors = new Map(packs.map(a => [a.name, new Set(anchorFilesOf(a))]));
  const baseCount = new Map<string, number>();
  for (const set of anchors.values()) { for (const f of set) { baseCount.set(base(f), (baseCount.get(base(f)) ?? 0) + 1); } }
  const matchesAnchor = (file: string, a: KnowledgeArea) => {
    const set = anchors.get(a.name)!;
    if (set.has(file)) { return true; }
    const b = base(file);
    if ([...set].some(x => (!x.includes('/') && x === b) || (baseCount.get(b) === 1 && base(x) === b))) { return true; }
    return a.include.some(inc => { const i = norm(inc).replace(/\/?$/, '/'); return !nodePath.isAbsolute(inc) && file.startsWith(i); });
  };
  const direct = new Set<string>();
  for (const a of packs) {
    const hits = signalFiles.filter(f => matchesAnchor(f, a));
    if (hits.length) { add(a, 'code-ref', hits); hits.forEach(h => direct.add(h)); }
  }

  // Layer 2
  const lsp = input.lsp ?? defaultVsCodeLspBridge;
  if (root && lsp.findLinkedFiles && input.candidateFiles?.length) {
    const all = new Set([...anchors.values()].flatMap(s => [...s]));
    const linked = await timeout(lsp.findLinkedFiles(root, input.candidateFiles, all, LSP_TIMEOUT), LSP_TIMEOUT * 3, [] as string[]);
    for (const a of packs) {
      const hits = linked.map(norm).filter(f => anchors.get(a.name)!.has(f));
      if (hits.length) { add(a, 'lsp', hits); }
    }
  }

  // Layer 3
  if (root && signalFiles.length) {
    const commits = await commitHistory(root);
    if (commits.length) {
      for (const f of signalFiles) {
        const withFile = commits.filter(c => c.includes(f));
        if (!withFile.length) { continue; }
        for (const a of packs) {
          if (matchesAnchor(f, a)) { continue; }
          const co = withFile.filter(c => c.some(x => x !== f && matchesAnchor(x, a))).length;
          if (co >= 2 && co / withFile.length >= 0.35) { add(a, 'co-change', [f]); }
        }
      }
    }
  }

  // Layer 4
  const query = [input.taskText ?? '', ...signalFiles.map(f => base(f).replace(/\.[^.]+$/, ''))].join(' ');
  const diffBody = (input.diffText ?? '').split(/\r?\n/).filter(l => /^[+-](?![+-]{2})/.test(l)).map(l => l.slice(1)).join('\n');
  for (const a of packs) {
    const idx = packIndex(a);
    const hits = query.trim() ? indexHits(a, query, idx) : undefined;
    if (hits) { add(a, 'index', hits); continue; }
    if (diffBody && !found.has(a.name)) {
      const d = indexHits(a, diffBody, idx);
      if (d) { add(a, 'diff', d); }
    }
  }

  // Cap and aggregate
  const all = [...found.values()];
  const kept = all.filter(p => p.reasons.includes('pinned') || p.reasons.includes('menu'));
  const auto = all.filter(p => !kept.includes(p) && p.reasons.some(r => AUTO.includes(r))).sort((x, y) => y.score - x.score || x.area.name.localeCompare(y.area.name));
  const result = [...kept, ...auto.slice(0, input.maxAutoPacks ?? 4)];
  const efforts = [...result.map(p => p.area), ...everyone].map(a => a.minEffort?.toLowerCase()).filter((e): e is string => !!e && EFFORT.includes(e));
  const minEffort = efforts.sort((x, y) => EFFORT.indexOf(y) - EFFORT.indexOf(x))[0];
  const requiredReviewers = [...new Set(result.flatMap(p => p.area.requireReview ?? []))];
  const recall = recallReceipts(input.receipts ?? (root ? listRunReceipts(root) : []), signalFiles, result.flatMap(p => [...anchors.get(p.area.name) ?? []]));
  return { packs: result, everyone, minEffort, requiredReviewers, menu: knowledgeMenu(areas), recall };
}

/**
 * Receipts whose files overlap the task's own files first, then the matched packs' files;
 * newest first within each, at most `MAX_RECALL`.
 */
export function recallReceipts(receipts: readonly RunReceipt[], taskFiles: string[], packFiles: string[]): Array<{ key: string; line: string }> {
  if (!receipts.length || (!taskFiles.length && !packFiles.length)) { return []; }
  const overlaps = (r: RunReceipt, files: Set<string>) => r.files.some(f => files.has(norm(f)));
  const task = new Set(taskFiles.map(norm));
  const pack = new Set(packFiles.map(norm));
  const picked = [...receipts.filter(r => overlaps(r, task)), ...receipts.filter(r => !overlaps(r, task) && overlaps(r, pack))];
  return picked.slice(0, MAX_RECALL).map(r => ({ key: `receipt:${r.file ?? `${r.spec}#${r.run}`}`, line: receiptLine(r) }));
}

const CRITIC_FILES = new Set(['known-issues.md', 'notes.md', 'conventions.md', 'security.md']);

/**
 * The resolved packs as prompt text. A critic (a reviewer) gets each pack's metadata and its
 * known issues, notes, conventions and security files only, to stay short; a builder or
 * planner gets whole packs within the budget, the rest as contents pages. Packs in
 * `seenAreas` are skipped (already given this session) and the ones given are added to it.
 */
export function formatResolvedKnowledge(res: KnowledgeResolution, opts: { role?: 'builder' | 'critic' | 'planner'; seenAreas?: Set<string>; budgetTokens?: number } = {}): string {
  const seen = opts.seenAreas;
  const budget = opts.budgetTokens ?? FULL_LOAD_TOKENS;
  const packs = res.packs.filter(p => !seen?.has(p.area.name));
  // (receipt lines are given once per session too: their keys go in the same set)
  const recall = (res.recall ?? []).filter(r => !seen?.has(r.key));
  recall.forEach(r => seen?.add(r.key));
  const recallText = recall.length ? ['## Recent runs on these files (run receipts)', '', ...recall.map(r => `- ${r.line}`)].join('\n') : '';
  if (!packs.length) { return recallText; }
  let used = 0;
  const parts = packs.map(({ area: a, reasons }) => {
    seen?.add(a.name);
    const meta = [a.minEffort && `min effort: ${a.minEffort}`, a.requireReview?.length && `review by: ${a.requireReview.join(', ')}`].filter(Boolean).join('; ');
    const head = `## ${a.title} (area \`${a.name}\`, matched by ${reasons.join(', ')})${a.description ? `\n${a.description}` : ''}${meta ? `\n${meta}` : ''}`;
    let files = a.files.filter(f => base(norm(f.path)) !== 'sources.md');
    if (opts.role === 'critic') {
      const critic = files.filter(f => CRITIC_FILES.has(base(norm(f.path)).toLowerCase()));
      if (critic.length) { files = critic; }
    }
    const tokens = files.reduce((n, f) => n + f.tokens, 0);
    if (used + tokens <= budget) {
      used += tokens;
      return [head, ...files.map(f => { const t = read(f.path).trim(); return t ? `### ${f.rel}\n\n${t}` : ''; }).filter(Boolean)].join('\n\n');
    }
    return `${head}\n\nToo large to include here (~${tokens} tokens): read the files you need.\n${files.map(f => `- ${f.path}: ${f.heading || '(empty)'} (~${f.tokens} tokens)`).join('\n')}`;
  });
  return ['Knowledge packs for this task: prefer them to what you remember.', '', ...parts, ...(recallText ? ['', recallText] : [])].join('\n');
}
