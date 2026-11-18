import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { KnowledgeArea } from './Knowledge';

const run = promisify(execFile);

/**
 * Knowledge health: what may have gone stale in a knowledge folder, found without a model
 * (free, so it can run every day). Only what it flags goes to an agent (Refresh), which
 * checks each item against the code and the sources and proposes the fixes.
 *
 * - The code moved: a file a topic file points to (`src/render.ts`, `render.ts:120`) is gone,
 *   or changed (git) after the topic file was last verified.
 * - The world moved: a source in sources.md has a newer release (GitHub, npm, PyPI, Hugging
 *   Face) than when it was read.
 * - Age: a topic file not verified within the folder's `review-every` (e.g. 30d).
 * - notes.md has grown past ~20 notes: time to merge them into the topic files.
 *
 * A topic file records when it was last checked in its front matter: `verified: 2026-11-16`
 * (else its modification date counts).
 */

export type IssueKind = 'missing-ref' | 'changed-ref' | 'newer-source' | 'age' | 'notes';
export interface HealthIssue { area: string; file?: string; kind: IssueKind; text: string; ref?: string }

/** Build files without an extension that still count as code. */
const BUILD_FILES = 'Dockerfile|Makefile|CMakeLists\\.txt|Justfile|Containerfile|GNUmakefile|Rakefile|Gemfile|Vagrantfile|Procfile';
/** A file name with an extension (1-10 letters or digits, at least one letter): any language. */
const NAME = '[\\w.-]*[\\w-]\\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,10}';
/**
 * `path/to/file.ext` (any extension, at least one folder), `file.ext:120`, or a known build
 * file (`deploy/Dockerfile`, `Makefile:12`), in backticks or bare. No per-language list, so
 * Rust, C#, shaders, protos and build files are found alike.
 */
const REF = new RegExp(`(?:^|[\\s\`'"(\\[])((?:[\\w.-]+\\/)+(?:${NAME}|(?:${BUILD_FILES}))|(?:${NAME}|${BUILD_FILES}):\\d+)(?::(\\d+))?(?=[\\s\`'")\\],.;:]|$)`, 'g');

/** The code files a knowledge file points to (paths as written, without line numbers). */
export function codeRefs(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.replace(/^---\r?\n[\s\S]*?\r?\n---/, '').matchAll(REF)) {
    const p = m[1].replace(/:\d+$/, '');
    if (/^https?:|^www\./.test(p) || p.startsWith('.relay/knowledge/') || p.startsWith('..')) { continue; }
    out.add(p);
  }
  return [...out];
}

/** A file's `verified:` date (front matter), else undefined. */
export function verifiedDate(text: string): string | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return m ? /^verified\s*:\s*(\d{4}-\d{2}-\d{2})/m.exec(m[1])?.[1] : undefined;
}

/** Set a file's `verified:` date in its front matter (adding front matter when it has none). */
export function withVerified(text: string, date: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!m) { return `---\nverified: ${date}\n---\n${text}`; }
  const lines = m[1].split(/\r?\n/).filter(l => !/^verified\s*:/.test(l));
  return `---\n${[...lines, `verified: ${date}`].join('\n')}\n---\n${text.slice(m[0].length)}`;
}

/** `30d`, `4w`, `3m` → days. */
export function reviewDays(value: string | undefined): number | undefined {
  const m = /^(\d+)\s*([dwm])$/i.exec(value?.trim() ?? '');
  return m ? Number(m[1]) * ({ d: 1, w: 7, m: 30 } as Record<string, number>)[m[2].toLowerCase()] : undefined;
}

/** Where a code path is: the project root first, then the folders the area includes. */
function resolveRef(ref: string, area: KnowledgeArea): string | undefined {
  const roots = [area.root, ...area.include.map(i => area.root ? nodePath.join(area.root, i) : i)].filter((r): r is string => !!r);
  for (const r of roots) {
    const p = nodePath.join(r, ref);
    if (fs.existsSync(p)) { return p; }
  }
  // A short path (file.ts:12): anywhere under the root, found by git
  return undefined;
}

/** When git last changed a file (ISO date), if it is in a repo. */
async function lastChanged(root: string, file: string): Promise<string | undefined> {
  try {
    const { stdout } = await run('git', ['-C', root, 'log', '-1', '--format=%cs', '--', file], { timeout: 10_000 });
    return stdout.trim() || undefined;
  } catch { return undefined; }
}

/** A short path like render.ts: the tracked files with that name. */
async function findTracked(root: string, name: string): Promise<string[]> {
  try {
    const { stdout } = await run('git', ['-C', root, 'ls-files', `*${name}`], { timeout: 10_000 });
    return stdout.split('\n').filter(Boolean);
  } catch { return []; }
}

const today = () => new Date().toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/** The free checks for one folder (code refs, age, notes); sources are checked separately. */
export async function checkArea(area: KnowledgeArea, reviewEvery?: string, now = today()): Promise<HealthIssue[]> {
  const issues: HealthIssue[] = [];
  const days = reviewDays(reviewEvery);
  const own = area.files.filter(f => f.path.startsWith(area.dir + nodePath.sep));
  for (const f of own) {
    const name = nodePath.basename(f.path);
    if (['README.md', 'sources.md'].includes(name)) { continue; }
    let text = '';
    try { text = fs.readFileSync(f.path, 'utf8'); } catch { continue; }
    if (name === 'notes.md') {
      const count = (text.match(/^- \d{4}-\d{2}-\d{2}:/gm) ?? []).length;
      if (count > 20) { issues.push({ area: area.name, file: f.rel, kind: 'notes', text: `notes.md has ${count} notes: merge them into the topic files and clear them.` }); }
      continue;
    }
    const verified = verifiedDate(text) ?? fs.statSync(f.path).mtime.toISOString().slice(0, 10);
    if (days !== undefined && daysBetween(verified, now) > days) {
      issues.push({ area: area.name, file: f.rel, kind: 'age', text: `${f.rel} was last verified ${verified} (review every ${reviewEvery}).` });
    }
    if (!area.root) { continue; }
    for (const ref of codeRefs(text)) {
      let target = resolveRef(ref, area);
      if (!target && !ref.includes('/')) {
        const found = await findTracked(area.root, ref.replace(/:\d+$/, ''));
        target = found.length === 1 ? nodePath.join(area.root, found[0]) : undefined;
        if (found.length > 1) { continue; } // ambiguous short name: not judged
      }
      if (!target) {
        issues.push({ area: area.name, file: f.rel, kind: 'missing-ref', ref, text: `${f.rel} points to ${ref}, which no longer exists.` });
        continue;
      }
      const changed = await lastChanged(area.root, target);
      if (changed && changed > verified) {
        issues.push({ area: area.name, file: f.rel, kind: 'changed-ref', ref, text: `${ref} changed on ${changed}, after ${f.rel} was verified (${verified}).` });
      }
    }
  }
  return issues;
}

/** A source in sources.md: its title, URL and the date it was read. */
export function parseSources(text: string): Array<{ title: string; url: string; read?: string }> {
  return [...text.matchAll(/\[([^\]]+)\]\((https?:[^)\s]+)\)(?:[^\n]*?read (\d{4}-\d{2}-\d{2}))?/g)].map(m => ({ title: m[1], url: m[2], read: m[3] }));
}

/**
 * Where to ask whether a source has a newer release: GitHub releases, npm, PyPI, Hugging
 * Face. Other pages are not judged (a page's own dates are unreliable).
 */
export function releaseFeed(url: string): { kind: 'github' | 'npm' | 'pypi' | 'hf'; api: string } | undefined {
  const u = url.replace(/[#?].*$/, '').replace(/\/$/, '');
  let m = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)/.exec(u);
  if (m) { return { kind: 'github', api: `https://api.github.com/repos/${m[1]}/${m[2].replace(/\.git$/, '')}/releases/latest` }; }
  m = /^https?:\/\/(?:www\.)?npmjs\.com\/package\/((?:@[\w.-]+\/)?[\w.-]+)/.exec(u);
  if (m) { return { kind: 'npm', api: `https://registry.npmjs.org/${m[1]}` }; }
  m = /^https?:\/\/pypi\.org\/project\/([\w.-]+)/.exec(u);
  if (m) { return { kind: 'pypi', api: `https://pypi.org/pypi/${m[1]}/json` }; }
  m = /^https?:\/\/huggingface\.co\/(?!datasets\/|spaces\/|docs\/|blog\/)([\w.-]+\/[\w.-]+)/.exec(u);
  if (m) { return { kind: 'hf', api: `https://huggingface.co/api/models/${m[1]}` }; }
  return undefined;
}

/** The latest release's version and date from a feed's answer. */
export function latestFrom(kind: 'github' | 'npm' | 'pypi' | 'hf', json: any): { version?: string; date?: string } | undefined {
  try {
    if (kind === 'github') { return { version: json.tag_name, date: String(json.published_at ?? '').slice(0, 10) }; }
    if (kind === 'npm') { const v = json['dist-tags']?.latest; return { version: v, date: String(json.time?.[v] ?? '').slice(0, 10) }; }
    if (kind === 'pypi') { const v = json.info?.version; return { version: v, date: String(json.releases?.[v]?.[0]?.upload_time ?? '').slice(0, 10) }; }
    return { date: String(json.lastModified ?? '').slice(0, 10) };
  } catch { return undefined; }
}

/** Sources with a release newer than the date they were read (network: public release feeds only). */
export async function checkSources(area: KnowledgeArea, fetcher: (url: string) => Promise<any> = defaultFetch): Promise<HealthIssue[]> {
  const path = nodePath.join(area.dir, 'sources.md');
  let text = '';
  try { text = fs.readFileSync(path, 'utf8'); } catch { return []; }
  const issues: HealthIssue[] = [];
  const seen = new Set<string>();
  for (const s of parseSources(text)) {
    const feed = releaseFeed(s.url);
    if (!feed || !s.read || seen.has(feed.api)) { continue; }
    seen.add(feed.api);
    const latest = latestFrom(feed.kind, await fetcher(feed.api).catch(() => undefined));
    if (latest?.date && latest.date > s.read) {
      issues.push({ area: area.name, file: 'sources.md', kind: 'newer-source', ref: s.url,
        text: `${s.title} has ${latest.version ? `a newer release (${latest.version}, ${latest.date})` : `changed (${latest.date})`} since it was read (${s.read}).` });
    }
  }
  return issues;
}

async function defaultFetch(url: string): Promise<any> {
  const res = await fetch(url, { headers: { 'user-agent': 'relay-vscode', accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) { throw new Error(`${res.status}`); }
  return res.json();
}
