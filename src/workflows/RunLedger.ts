import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';

/**
 * The run clipboard: what a run's stages and hand-offs have produced (scope, design, diff,
 * checks, reviews), as short items with the full text kept in a file beside them. Each
 * session is sent only what it has not seen yet, plus a one-line index of everything, so
 * a long run does not resend every earlier result on every turn.
 *
 * Kept in extension storage (`<storageDir>/runs/<runId>/`), never in the user's project.
 */

export type LedgerKind = 'scope' | 'design' | 'diff' | 'check' | 'review' | 'note' | 'knowledge' | 'result' | 'acceptance';

export interface LedgerFinding { severity?: 'must-fix' | 'nit'; file?: string; line?: number; message: string }

/** A verifier's claim about one acceptance item (`submit_result`'s `acceptance`): item number, met, evidence paths. */
export interface LedgerAcceptanceClaim { item: number; met: boolean; evidence: string[] }

export interface LedgerItem {
  id: string;
  kind: LedgerKind;
  author: string;
  stage?: string;
  round: number;
  summary: string;
  body?: string;
  files?: string[];
  baseSha?: string;
  headSha?: string;
  passed?: boolean;
  verdict?: 'approved' | 'changes-needed';
  findings?: LedgerFinding[];
  /** Kind `acceptance` only (never with a verdict: it is not a critic's review). */
  acceptance?: LedgerAcceptanceClaim[];
  artifactPath?: string;
  createdAt: number;
}

export interface LedgerMetrics { packetsBuilt: number; charsSent: number; rawBaselineChars: number; savedChars: number }

interface LedgerFile { runId: string; goal: string; rootSessionId?: string; createdAt: number; items: LedgerItem[]; metrics: LedgerMetrics }

const INLINE_MAX = 16_000;

/** Longer than `max`: the beginning and the end, with how much was cut said in the text. */
function clipMiddle(s: string, max: number): string {
  if (s.length <= max) { return s; }
  const head = Math.ceil(max / 2);
  return `${s.slice(0, head)}\n\n[... ${s.length - max} of ${s.length} characters cut here ...]\n\n${s.slice(s.length - (max - head))}`;
}

/** The first line worth showing: not empty, not a heading, not a verdict line. */
function firstMeaningfulLine(text: string): string {
  const line = text.split(/\r?\n/).map(l => l.trim()).find(l => l && !/^#{1,6}\s/.test(l) && !/^VERDICT\s*:/i.test(l) && !/^[-=*_`]{3,}$/.test(l)) ?? '';
  const plain = line.replace(/^[-*>]\s+/, '').replace(/\*\*/g, '');
  return plain.length > 200 ? `${plain.slice(0, 199)}…` : plain;
}

export class RunLedger {
  private readonly data: LedgerFile;
  private readonly seenItemsBySession = new Map<string, Set<string>>();
  private readonly seenGoalBySession = new Set<string>();
  private readonly seenPacksBySession = new Map<string, Set<string>>();

  constructor(private readonly dir: string, data: LedgerFile) { this.data = data; }

  get runId(): string { return this.data.runId; }
  get goal(): string { return this.data.goal; }
  get rootSessionId(): string | undefined { return this.data.rootSessionId; }
  get metrics(): LedgerMetrics { return this.data.metrics; }

  items(): readonly LedgerItem[] { return this.data.items; }
  latest(kind: LedgerKind): LedgerItem | undefined { return [...this.data.items].reverse().find(i => i.kind === kind); }
  getItem(id: string): LedgerItem | undefined { return this.data.items.find(i => i.id === id); }

  /** Add an item (id `<kind>-<n>`); its body, if any, also goes to `<id>.md`. Saved at once. */
  append(item: Omit<LedgerItem, 'id' | 'createdAt' | 'artifactPath'>): LedgerItem {
    const n = this.data.items.filter(i => i.kind === item.kind).length + 1;
    const full: LedgerItem = { ...item, id: `${item.kind}-${n}`, createdAt: Date.now() };
    if (full.body?.trim()) {
      fs.mkdirSync(this.dir, { recursive: true });
      full.artifactPath = nodePath.join(this.dir, `${full.id}.md`);
      fs.writeFileSync(full.artifactPath, `# ${full.kind}: ${full.summary}\n\n${full.body}\n`);
    }
    this.data.items.push(full);
    this.save();
    return full;
  }

  /** An agent's reply as an item, when it did not call submit_result: its verdict line and first real line. */
  recordOutcomeFallback(opts: { author: string; stage?: string; round: number; kind?: LedgerKind; text: string; files?: string[] }): LedgerItem {
    const v = /^\s*\**VERDICT\**\s*:\s*\**\s*(APPROVED|CHANGES[\s_-]*NEEDED)/im.exec(opts.text)?.[1];
    const verdict = v ? (/^APPROVED$/i.test(v) ? 'approved' as const : 'changes-needed' as const) : undefined;
    return this.append({
      kind: opts.kind ?? (verdict ? 'review' : 'result'), author: opts.author, stage: opts.stage, round: opts.round,
      summary: firstMeaningfulLine(opts.text) || '(no summary)', body: opts.text, files: opts.files, verdict,
    });
  }

  /** Knowledge areas this session has not been given yet. */
  unseenKnowledgeAreas(sessionId: string, names: string[]): string[] {
    const seen = this.seenPacksBySession.get(sessionId);
    return names.filter(n => !seen?.has(n));
  }

  markKnowledgeSeen(sessionId: string, names: string[]): void {
    const seen = this.seenPacksBySession.get(sessionId) ?? new Set<string>();
    names.forEach(n => seen.add(n));
    this.seenPacksBySession.set(sessionId, seen);
  }

  /** One line for an item in the index. */
  private indexLine(i: LedgerItem): string {
    const extra = [
      i.files?.length ? `files: ${i.files.join(', ')}` : '',
      i.baseSha || i.headSha ? `${i.baseSha ?? ''}..${i.headSha ?? ''}` : '',
      i.passed !== undefined ? (i.passed ? 'passed' : 'FAILED') : '',
      i.verdict ? `verdict: ${i.verdict}` : '',
      i.artifactPath ? `full text: ${i.artifactPath}` : '',
    ].filter(Boolean).join('; ');
    return `- [${i.id}] ${i.kind} (${i.author}, r${i.round}): ${i.summary}${extra ? ` (${extra})` : ''}`;
  }

  /**
   * What a session is sent for its next job: the goal (in full the first time, as a
   * reminder after), the clipboard index, the bodies of items it has not seen (a passing
   * check needs only its index line), knowledge not yet given, and the job.
   */
  contextPacket(opts: { sessionId: string; job: string; inlineKinds?: LedgerKind[]; maxInlineChars?: number; feedback?: string; resolvedKnowledgeText?: string; knowledgeAreaNames?: string[] }): string {
    const { sessionId } = opts;
    const seen = this.seenItemsBySession.get(sessionId) ?? new Set<string>();
    this.seenItemsBySession.set(sessionId, seen);
    const parts: string[] = [];
    if (this.seenGoalBySession.has(sessionId)) {
      parts.push(`Goal (as before): ${firstMeaningfulLine(this.goal) || this.goal.slice(0, 200)}`);
    } else {
      parts.push(`## Goal\n\n${this.goal}`);
      this.seenGoalBySession.add(sessionId);
    }
    const items = this.data.items;
    if (items.length) { parts.push(`## Run clipboard\n\n${items.map(i => this.indexLine(i)).join('\n')}`); }
    const fresh = items.filter(i => !seen.has(i.id) && i.body?.trim() && (!opts.inlineKinds || opts.inlineKinds.includes(i.kind)) && !(i.kind === 'check' && i.passed === true));
    for (const i of fresh) { parts.push(`### [${i.id}] ${i.kind}: ${i.summary}\n\n${clipMiddle(i.body!, opts.maxInlineChars ?? INLINE_MAX)}`); }
    items.forEach(i => seen.add(i.id));
    if (opts.resolvedKnowledgeText?.trim()) {
      const names = opts.knowledgeAreaNames ?? [];
      if (!names.length || this.unseenKnowledgeAreas(sessionId, names).length) { parts.push(opts.resolvedKnowledgeText.trim()); }
      this.markKnowledgeSeen(sessionId, names);
    }
    if (opts.feedback?.trim()) { parts.push(`## Feedback to address\n\n${opts.feedback.trim()}`); }
    parts.push(`## Your job\n\n${opts.job}`);
    const packet = parts.join('\n\n');
    const m = this.data.metrics;
    m.packetsBuilt++;
    m.charsSent += packet.length;
    m.rawBaselineChars += this.goal.length + items.reduce((n, i) => n + (i.body?.length ?? i.summary.length), 0) + (opts.resolvedKnowledgeText?.length ?? 0) + (opts.feedback?.length ?? 0) + opts.job.length;
    m.savedChars = Math.max(0, m.rawBaselineChars - m.charsSent);
    this.save();
    return packet;
  }

  save(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(nodePath.join(this.dir, 'ledger.json'), JSON.stringify(this.data, null, 1));
  }
}

/** The runs kept in extension storage. */
/** A run id: letters, digits, `_` and `-` only. */
const SAFE_RUN_ID = /^[a-zA-Z0-9_-]+$/;

export class RunLedgerStore {
  private readonly open = new Map<string, RunLedger>();
  constructor(private readonly storageDir: string) {}

  private dirOf(runId: string): string { return nodePath.join(this.runsDir, runId); }
  /** The folder every run's files live under (nothing outside it is a run's artifact). */
  get runsDir(): string { return nodePath.join(this.storageDir, 'runs'); }
  private created = 0;

  create(goal: string, rootSessionId?: string): RunLedger {
    // (every 10th run prunes old ones, so a long-running window stays bounded)
    if (++this.created % 10 === 0) { try { this.prune(); } catch { /* best effort */ } }
    const runId = `${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString('hex')}`;
    const ledger = new RunLedger(this.dirOf(runId), { runId, goal, rootSessionId, createdAt: Date.now(), items: [], metrics: { packetsBuilt: 0, charsSent: 0, rawBaselineChars: 0, savedChars: 0 } });
    ledger.save();
    this.open.set(runId, ledger);
    return ledger;
  }

  get(runId: string): RunLedger | undefined {
    if (!SAFE_RUN_ID.test(runId)) { return undefined; }
    return this.open.get(runId) ?? this.load(runId);
  }

  /** A run from disk (undefined when missing or unreadable). */
  load(runId: string): RunLedger | undefined {
    // (no dots: "." and ".." would leave runs/)
    if (!SAFE_RUN_ID.test(runId)) { return undefined; }
    try {
      const data = JSON.parse(fs.readFileSync(nodePath.join(this.dirOf(runId), 'ledger.json'), 'utf8')) as LedgerFile;
      if (!Array.isArray(data.items)) { return undefined; }
      const ledger = new RunLedger(this.dirOf(runId), data);
      this.open.set(runId, ledger);
      return ledger;
    } catch { return undefined; }
  }

  /** Keep the newest `maxRuns` runs younger than `maxAgeMs`; delete the rest. */
  prune(maxRuns = 40, maxAgeMs = 7 * 86_400_000): void {
    const root = nodePath.join(this.storageDir, 'runs');
    let names: string[] = [];
    try { names = fs.readdirSync(root); } catch { return; }
    const runs = names.map(name => {
      let at = 0;
      try { at = fs.statSync(nodePath.join(root, name, 'ledger.json')).mtimeMs; } catch { /* broken run */ }
      return { name, at };
    }).sort((a, b) => b.at - a.at);
    const now = Date.now();
    runs.forEach((r, i) => {
      if (i >= maxRuns || now - r.at > maxAgeMs) {
        fs.rmSync(nodePath.join(root, r.name), { recursive: true, force: true });
        this.open.delete(r.name);
      }
    });
  }
}

/** Which session plays which role in which run: one phonebook for workflows and hand-offs. */
export class RunSessionRegistry {
  private readonly byRole = new Map<string, string>();
  private readonly bySession = new Map<string, { runId: string; role: string; shard: string }>();

  private key(runId: string, role: string, shard: string): string { return `${runId}\n${role}\n${shard}`; }

  bind(runId: string, role: string, sessionId: string, shard = 'main'): void {
    const k = this.key(runId, role, shard);
    const old = this.byRole.get(k);
    if (old && old !== sessionId) { this.bySession.delete(old); }
    this.byRole.set(k, sessionId);
    this.bySession.set(sessionId, { runId, role, shard });
  }

  get(runId: string, role: string, shard = 'main'): string | undefined { return this.byRole.get(this.key(runId, role, shard)); }

  lookupSession(sessionId: string): { runId: string; role: string; shard: string } | undefined { return this.bySession.get(sessionId); }

  forgetSession(sessionId: string): void {
    const at = this.bySession.get(sessionId);
    if (!at) { return; }
    this.bySession.delete(sessionId);
    const k = this.key(at.runId, at.role, at.shard);
    if (this.byRole.get(k) === sessionId) { this.byRole.delete(k); }
  }

  clearRun(runId: string): void {
    for (const [sid, at] of this.bySession) { if (at.runId === runId) { this.forgetSession(sid); } }
  }
}
