import * as fs from 'node:fs';
import * as nodePath from 'node:path';

import { listItem, parseFrontMatter, yamlValue } from '../utils/FrontMatter';
import { parseList } from '../team/AgentDefinitions';

/**
 * Run receipts: what a run started from a slice spec did, as a report in the project's
 * `.relay/reports/` (`kind: receipt`), so a slice's status can be derived from evidence and
 * later turns can recall recent runs on the same files. A receipt holds only structure:
 * the spec path, run id, commits, check outcome, verdicts, rounds, file paths, item and event
 * counts. Never prompt text, reply text, ledger summaries or file contents.
 */

export type ReceiptVerdict = 'approved' | 'changes-needed' | 'unreviewed' | 'clean';

export interface RunReceipt {
  /** Absolute path of the receipt file (set by `listRunReceipts`). */
  file?: string;
  title: string;
  /** `YYYY-MM-DD`. */
  date: string;
  /** Repo-relative path of the slice spec, `/` separated. */
  spec: string;
  /** The run ledger's id. */
  run: string;
  baseSha?: string;
  headSha?: string;
  /** The last project check: passed, failed, or none ran. */
  checkPassed?: boolean;
  verdict: ReceiptVerdict;
  rounds: number;
  files: string[];
  stalePacks: string[];
}

/** What a receipt is written from (`receiptInputFrom` builds it from the ledger and the journal). */
export interface ReceiptInput extends Omit<RunReceipt, 'file' | 'date' | 'title'> {
  title?: string;
  date?: Date;
  /** Ledger items by kind (`check: 2`, `review: 3`, ...). */
  itemCounts?: Record<string, number>;
  /** Project checks run, and how many passed. */
  checks?: { run: number; passed: number; durationMs?: number };
  /** Each critic's latest verdict (agent names only). */
  critics?: Array<{ author: string; verdict: string; round: number }>;
  /** Journal events of this run by type. */
  eventCounts?: Record<string, number>;
}

/** The fields of a ledger item a receipt may read (structure only: never `summary` or `body`). */
export interface ReceiptLedgerItem { kind: string; author: string; round: number; files?: string[]; baseSha?: string; headSha?: string; passed?: boolean; verdict?: string }

const SHA = /^[0-9a-f]{7,40}$/i;
const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'run';
const posix = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');

export function reportsDirOf(wsRoot: string): string {
  return nodePath.join(wsRoot, '.relay', 'reports');
}

/**
 * A receipt's input from a run: the ledger's items (checks, reviews, diffs; their text is not
 * read), the journal's events of the run (counted by type), and the files the turn changed.
 * Verdict: approved when every review of the last reviewed round approved, changes-needed
 * when one did not, unreviewed when nothing reviewed.
 */
export function receiptInputFrom(run: {
  spec: string; runId: string; items: readonly ReceiptLedgerItem[]; events?: ReadonlyArray<{ type: string; runId?: unknown }>;
  changedFiles?: string[]; baseSha?: string; headSha?: string; stalePacks?: string[]; title?: string;
}): ReceiptInput {
  const items = run.items;
  const itemCounts: Record<string, number> = {};
  for (const i of items) { itemCounts[i.kind] = (itemCounts[i.kind] ?? 0) + 1; }
  const checks = items.filter(i => i.kind === 'check' && typeof i.passed === 'boolean');
  const reviews = items.filter(i => i.kind === 'review' && i.verdict);
  const lastRound = Math.max(0, ...reviews.map(r => r.round));
  const latest = reviews.filter(r => r.round === lastRound);
  const latestByAuthor = new Map<string, ReceiptLedgerItem>();
  for (const r of reviews) { latestByAuthor.set(r.author, r); }
  const verdict: ReceiptVerdict = !latest.length ? 'unreviewed' : latest.every(r => r.verdict === 'approved') ? 'approved' : 'changes-needed';
  const diffs = items.filter(i => i.kind === 'diff');
  const eventCounts: Record<string, number> = {};
  for (const e of run.events ?? []) {
    if (e.runId === run.runId) { eventCounts[e.type] = (eventCounts[e.type] ?? 0) + 1; }
  }
  const files = [...new Set([...(run.changedFiles ?? []), ...items.flatMap(i => i.files ?? [])].map(posix).filter(Boolean))].sort();
  return {
    title: run.title,
    spec: posix(run.spec),
    run: run.runId,
    baseSha: diffs.find(d => d.baseSha)?.baseSha ?? run.baseSha,
    headSha: [...diffs].reverse().find(d => d.headSha)?.headSha ?? run.headSha,
    checkPassed: checks.length ? checks[checks.length - 1].passed : undefined,
    verdict,
    rounds: Math.max(0, ...items.map(i => i.round)),
    files,
    stalePacks: run.stalePacks ?? [],
    itemCounts,
    checks: { run: checks.length, passed: checks.filter(c => c.passed).length },
    critics: [...latestByAuthor.values()].map(r => ({ author: r.author, verdict: r.verdict!, round: r.round })),
    eventCounts,
  };
}

const cell = (s: string) => s.replace(/[|\r\n]+/g, ' ').trim();
const list = (xs: string[]) => `[${xs.map(listItem).filter(Boolean).join(', ')}]`;

/** Write a receipt to `<wsRoot>/.relay/reports/<date>-receipt-<slug>.md`; returns its path (never overwrites one). */
export function writeRunReceipt(wsRoot: string, input: ReceiptInput): string {
  const dir = reportsDirOf(wsRoot);
  const date = (input.date ?? new Date()).toISOString().slice(0, 10);
  const spec = posix(input.spec);
  const title = input.title?.trim() || `Run receipt: ${nodePath.posix.basename(spec, '.md')}`;
  const base = `${date}-receipt-${slugOf(`${nodePath.posix.basename(spec, '.md')}-${input.run}`)}`;
  fs.mkdirSync(dir, { recursive: true });
  let file = nodePath.join(dir, `${base}.md`);
  for (let n = 2; fs.existsSync(file); n++) { file = nodePath.join(dir, `${base}-${n}.md`); }
  const sha = (s?: string) => (s && SHA.test(s) ? s : 'none');
  const head = [
    '---',
    `title: ${yamlValue(title)}`,
    `date: ${date}`,
    'kind: receipt',
    `spec: ${yamlValue(spec)}`,
    `run: ${yamlValue(input.run)}`,
    `base-sha: ${sha(input.baseSha)}`,
    `head-sha: ${sha(input.headSha)}`,
    `check-passed: ${input.checkPassed === undefined ? 'none' : String(input.checkPassed)}`,
    `verdict: ${input.verdict}`,
    `rounds: ${Math.max(0, Math.floor(input.rounds))}`,
    `files: ${list(input.files)}`,
    `stale-packs: ${list(input.stalePacks)}`,
    '---',
  ];
  const checks = input.checks;
  const body = [
    '',
    `# ${title}`,
    '',
    '| | |',
    '| --- | --- |',
    `| Spec | \`${cell(spec)}\` |`,
    `| Run | \`${cell(input.run)}\` |`,
    `| Commits | ${sha(input.baseSha)} → ${sha(input.headSha)} |`,
    `| Project check | ${input.checkPassed === undefined ? 'none ran' : input.checkPassed ? 'passed' : 'failed'}${checks?.run ? ` (${checks.passed}/${checks.run} passed${checks.durationMs ? `, ${Math.round(checks.durationMs / 1000)} s` : ''})` : ''} |`,
    `| Verdict | ${input.verdict} |`,
    `| Rounds | ${input.rounds} |`,
    `| Stale packs | ${input.stalePacks.map(cell).join(', ') || 'none'} |`,
  ];
  const table = (heading: string, cols: [string, string], rows: Array<[string, string | number]>) => {
    if (!rows.length) { return; }
    body.push('', `## ${heading}`, '', `| ${cols[0]} | ${cols[1]} |`, '| --- | --- |', ...rows.map(([a, b]) => `| ${cell(String(a))} | ${cell(String(b))} |`));
  };
  table('Ledger items', ['Kind', 'Count'], Object.entries(input.itemCounts ?? {}).sort());
  table('Critics', ['Critic', 'Verdict (round)'], (input.critics ?? []).map(c => [c.author, `${c.verdict} (${c.round})`]));
  table('Journal events', ['Type', 'Count'], Object.entries(input.eventCounts ?? {}).sort());
  table('Changed files', ['File', ''], input.files.map(f => [`\`${f}\``, '']));
  fs.writeFileSync(file, `${head.join('\n')}\n${body.join('\n')}\n`);
  return file;
}

/** A receipt file read back, or undefined when it is not one. */
export function parseRunReceipt(text: string, file?: string): RunReceipt | undefined {
  const { meta } = parseFrontMatter(text);
  if (meta.kind !== 'receipt' || !meta.spec) { return undefined; }
  const sha = (s?: string) => (s && SHA.test(s) ? s : undefined);
  const verdict = (['approved', 'changes-needed', 'unreviewed', 'clean'] as const).find(v => v === meta.verdict) ?? 'unreviewed';
  const rounds = Number.parseInt(meta.rounds ?? '0', 10);
  return {
    file,
    title: meta.title ?? '',
    date: meta.date ?? '',
    spec: posix(meta.spec),
    run: meta.run ?? '',
    baseSha: sha(meta['base-sha']),
    headSha: sha(meta['head-sha']),
    checkPassed: meta['check-passed'] === 'true' ? true : meta['check-passed'] === 'false' ? false : undefined,
    verdict,
    rounds: Number.isFinite(rounds) ? rounds : 0,
    files: parseList(meta.files).map(posix),
    stalePacks: parseList(meta['stale-packs']),
  };
}

/** The project's receipts, newest first (by date, then last written). Unreadable files are skipped. */
export function listRunReceipts(wsRoot: string): RunReceipt[] {
  const dir = reportsDirOf(wsRoot);
  let names: string[];
  try { names = fs.readdirSync(dir).filter(n => n.endsWith('.md')); } catch { return []; }
  const out: Array<{ r: RunReceipt; mtime: number }> = [];
  for (const n of names) {
    const file = nodePath.join(dir, n);
    let text: string;
    let mtime = 0;
    try { text = fs.readFileSync(file, 'utf8'); mtime = fs.statSync(file).mtimeMs; } catch { continue; }
    const r = parseRunReceipt(text, file);
    if (r) { out.push({ r, mtime }); }
  }
  // (same day: the later write first)
  return out.sort((a, b) => b.r.date.localeCompare(a.r.date) || b.mtime - a.mtime || nodePath.basename(b.r.file ?? '').localeCompare(nodePath.basename(a.r.file ?? ''))).map(x => x.r);
}

/** One line for recall: date, spec, verdict, check, a few files. */
export function receiptLine(r: RunReceipt): string {
  const files = r.files.slice(0, 3).map(f => `\`${f}\``).join(', ') + (r.files.length > 3 ? ` (+${r.files.length - 3})` : '');
  const check = r.checkPassed === undefined ? 'no check' : r.checkPassed ? 'check passed' : 'check failed';
  return `${r.date} · ${r.spec} · ${r.verdict} · ${check}${files ? ` · ${files}` : ''}`;
}
