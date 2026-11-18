import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type * as vscode from 'vscode';

import type { SessionManager } from '../core/SessionManager';
import type { ChatTurnRunner, TurnOutcome } from '../chat/RelayChatParticipant';
import { hasSubagentParts, pushSubagent, type SubagentState } from '../chat/proposed';
import { claimInstance, getAgentConfigs, releaseInstance, variantName } from '../config/AgentConfig';
import { knowledgeDirs, listAreas, type KnowledgeArea } from '../team/Knowledge';
import { resolveKnowledge } from '../team/KnowledgeResolver';
import type { QuotaRouter } from '../team/QuotaRouter';
import { describeSkip, effortAtLeast, executionRoutes, formatSessionModelLabel, routeLabel, runWithRateLimitRetry, type PlannedRouteChoice, type Route } from '../team/ModelRouting';
import { raiseEffort } from '../chat/TeamTurn';
import { firstLine } from '../protocol/ToolNames';
import { log } from '../utils/Logger';
import { parseFrontMatter } from '../utils/FrontMatter';
import { outsideRelayReason, specBodyHash } from '../roadmap/Roadmap';
import { traceEvent, traceFields, type TurnTrace } from '../trace/Trace';
import type { LedgerFinding, LedgerItem, RunLedger } from './RunLedger';

/**
 * Pre-code spec sign-off (`loop: signoff`, the `signoff_spec` tool): an author (Architect,
 * read-only) drafts or refines spec Markdown in its reply, rival critics raise objections
 * once, the author revises once and the critics check the revision once. Only every critic's
 * approval signs a spec off by itself; otherwise (no critic, or objections still open) the user
 * decides. Agents never write the spec: once it is approved, this engine writes it to a spec
 * location inside `<root>/.relay/` with `agreed-hash:` stamped, so the slice reads as `agreed`.
 */

export interface SpecFile {
  /** Relative to the workspace root, `/` separated, inside `.relay/`. */
  path: string;
  text: string;
}

export interface SpecSignoffOptions {
  /** What to draft or change. */
  request: string;
  /** The workspace root: specs are written only inside its `.relay/` folder. */
  wsRoot: string;
  /** The spec to refine or create (relative to the root); otherwise the author names its files. */
  specPath?: string;
  author?: string;
  /** Critics (default Reviewer); a Knowledge Pack's required read-only reviewer (Security) is added. */
  critics?: string[];
  sessionManager: SessionManager;
  runTurn: ChatTurnRunner;
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  ledger?: RunLedger;
  quota?: QuotaRouter;
  takeSubmittedResult?: (sessionId: string) => LedgerItem | undefined;
  /** Asked when the critics did not all approve (or there were none): true approves the spec. */
  confirm?: (text: string) => Promise<boolean>;
  autoApprove?: (sessionId: string) => void;
  pinned?: string;
  areas?: KnowledgeArea[];
  toolInvocationToken?: vscode.ChatParticipantToolToken;
  sessionResource?: vscode.Uri;
  trace?: TurnTrace;
  /** The user's steering notes (`<steering-note>` block), taken before each author turn. */
  steer?: () => string;
  /** Test hook: an agent's definition (default: the configured agent files). */
  agentDef?: (name: string) => { agent: string; model?: string; readOnly: boolean; effort?: string; fallbacks?: string[] } | undefined;
}

export interface SpecSignoffResult {
  ok: boolean;
  approved: boolean;
  /** Who approved: the critics (no must-fix left) or the user. */
  by?: 'critics' | 'user';
  files: string[];
  mustFix: LedgerFinding[];
  summary: string;
  error?: string;
}

/** A name the engine accepts for a spec folder or file: plain characters, no `.`/`..`. */
const SEG = '(?!\\.\\.?(?:/|$))[A-Za-z0-9._-]+';
/** The only places a signed-off spec is written: the project roadmap, `specs/`, a milestone folder. */
const SPEC_LOCATION = new RegExp(`^\\.relay/(?:roadmap\\.md|specs/${SEG}\\.md|milestones/${SEG}/${SEG}\\.md)$`);

/**
 * A spec path as the engine may write it: relative, `.md`, no `..` segment, and only
 * `.relay/roadmap.md`, `.relay/specs/<name>.md` or `.relay/milestones/<id>/<name>.md` (never
 * rules, agents, workflows, knowledge, skills or reports, which steer the team). No symbolic
 * link on the way (`outsideRelayReason`). With `scope` (the spec the caller named): a slice
 * spec allows only itself; a milestone roadmap allows only files in its milestone folder.
 * The absolute path, or an error message.
 */
export function resolveSpecPath(wsRoot: string, rel: string, scope?: string): { abs: string; rel: string } | string {
  const clean = String(rel ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean) { return 'no spec path given'; }
  if (nodePath.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) { return `${clean}: give a path relative to the project, inside .relay/`; }
  if (clean.split('/').some(seg => seg === '..')) { return `${clean}: ".." is not allowed in a spec path`; }
  if (!/\.md$/i.test(clean)) { return `${clean}: a spec is a .md file`; }
  if (!clean.startsWith('.relay/')) { return `${clean}: specs are written only inside .relay/`; }
  if (!SPEC_LOCATION.test(clean)) {
    return `${clean}: specs are written only as .relay/roadmap.md, .relay/specs/<name>.md or .relay/milestones/<milestone>/<name>.md`;
  }
  if (scope !== undefined) {
    const milestone = /^(\.relay\/milestones\/[^/]+)\/roadmap\.md$/.exec(scope);
    if (milestone) {
      if (!clean.startsWith(`${milestone[1]}/`)) { return `${clean}: this sign-off may write only inside ${milestone[1]}/`; }
    } else if (scope !== '.relay/roadmap.md' && clean !== scope) {
      return `${clean}: this sign-off may write only ${scope}`;
    }
  }
  const abs = nodePath.resolve(wsRoot, clean);
  const outside = outsideRelayReason(wsRoot, abs);
  if (outside) { return `${clean}: ${outside}`; }
  return { abs, rel: clean };
}

/**
 * Writes a checked spec path, refusing to follow a link put there since the check (where the
 * platform has `O_NOFOLLOW`).
 */
function writeSpecFile(wsRoot: string, rel: string, abs: string, text: string): string | undefined {
  fs.mkdirSync(nodePath.dirname(abs), { recursive: true });
  const again = outsideRelayReason(wsRoot, abs);
  if (again) { return `${rel}: ${again}`; }
  const c = fs.constants;
  const fd = fs.openSync(abs, c.O_WRONLY | c.O_CREAT | c.O_TRUNC | (c.O_NOFOLLOW ?? 0), 0o644);
  try { fs.writeFileSync(fd, text, 'utf8'); } finally { fs.closeSync(fd); }
  return undefined;
}

/**
 * The spec text with `agreed-hash:` set to its body's fingerprint (`specBodyHash`, what the
 * roadmap compares it with), added to the front matter or replacing an old one.
 */
export function stampAgreedHash(text: string): string {
  const { body } = parseFrontMatter(text);
  const hash = specBodyHash(body);
  const m = /^(﻿?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!m) { return `---\nagreed-hash: ${hash}\n---\n${text}`; }
  const lines = m[2].split(/\r?\n/).filter(l => !/^agreed-hash\s*:/i.test(l));
  lines.push(`agreed-hash: ${hash}`);
  return `${m[1]}${lines.join('\n')}${m[3]}${text.slice(m[0].length)}`;
}

/** Whether a run from a slice in this status must ask for sign-off first: never agreed, or changed since. */
export function specNeedsSignoff(status: string | undefined): boolean {
  return status === 'draft' || status === 'drifted';
}

/**
 * The user's sign-off of an existing spec file (Run Slice's `Sign off & build`): its
 * `agreed-hash` stamped in place. The written path, or an error message.
 */
export function signOffSpecFile(wsRoot: string, rel: string): { rel: string } | string {
  const where = resolveSpecPath(wsRoot, rel);
  if (typeof where === 'string') { return where; }
  let text: string;
  try { text = fs.readFileSync(where.abs, 'utf8'); } catch { return `${where.rel}: the spec file does not exist`; }
  if (isRoadmapFile(where.rel)) { return `${where.rel}: a roadmap is not a slice spec`; }
  const failed = writeSpecFile(wsRoot, where.rel, where.abs, stampAgreedHash(text));
  return failed ?? { rel: where.rel };
}

/** A milestone roadmap (or project roadmap): written, but never stamped (only slice specs are agreed). */
const isRoadmapFile = (rel: string) => /(^|\/)roadmap\.md$/i.test(rel);

/**
 * The files in an author's reply: each a `File: <path>` line followed by a fenced block
 * (three or more backticks). With none named and `fallbackPath` given, the last fenced
 * block, or the whole reply when it starts with front matter.
 */
export function parseSpecFiles(text: string, fallbackPath?: string): SpecFile[] {
  const files: SpecFile[] = [];
  const re = /^\s*(?:\*\*)?File:(?:\*\*)?\s*`?([^\s`]+)`?[ \t]*\r?\n(?:[ \t]*\r?\n)*(`{3,})[^\n]*\n([\s\S]*?)\n\2[ \t]*$/gim;
  for (const m of text.matchAll(re)) {
    files.push({ path: m[1].replace(/\\/g, '/').replace(/^\.\//, ''), text: `${m[3].replace(/\s+$/, '')}\n` });
  }
  if (files.length || !fallbackPath) { return files; }
  const blocks = [...text.matchAll(/^(`{3,})[^\n]*\n([\s\S]*?)\n\1[ \t]*$/gm)];
  const last = blocks.at(-1)?.[2];
  if (last?.trim()) { return [{ path: fallbackPath, text: `${last.replace(/\s+$/, '')}\n` }]; }
  if (/^﻿?---\r?\n/.test(text.trim())) { return [{ path: fallbackPath, text: `${text.trim()}\n` }]; }
  return [];
}

const FILE_FORMAT = [
  'Reply with the complete text of each file: a line `File: <path>` (relative to the project, inside `.relay/`),',
  'then a fenced block (use four backticks when the file itself holds code fences) with the whole file.',
  'Front matter is one `key: value` per line with `[a, b]` lists (not YAML). Do not add `agreed-hash`: Relay stamps it once the spec is signed off.',
  'Do not edit files yourself: Relay writes them after sign-off.',
].join(' ');

function findingLines(findings: LedgerFinding[]): string {
  return findings.map(f => `- ${f.severity ? `[${f.severity}] ` : ''}${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}: ` : ''}${f.message}`).join('\n');
}

/** Findings from a critic's reply when it did not call submit_result: its bullet lines. */
function textFindings(text: string): LedgerFinding[] {
  return text.split(/\r?\n/).map(l => /^\s*[-*]\s+(?:\[(must-fix|nit)\]\s*)?(.+)$/i.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map(m => ({ message: m[2].trim(), ...(m[1] ? { severity: m[1].toLowerCase() as 'must-fix' | 'nit' } : {}) }));
}

/**
 * The must-fix objections of one critic: findings marked must-fix; a "changes needed" verdict
 * with no severities counts all its findings (or its summary) as must-fix.
 */
export function mustFixOf(verdict: 'approved' | 'changes-needed', findings: LedgerFinding[], summary: string): LedgerFinding[] {
  const marked = findings.filter(f => f.severity === 'must-fix');
  if (marked.length || verdict === 'approved') { return marked; }
  const unmarked = findings.filter(f => !f.severity);
  return unmarked.length ? unmarked.map(f => ({ ...f, severity: 'must-fix' as const })) : [{ severity: 'must-fix', message: summary || 'Changes needed.' }];
}

export async function runSpecSignoff(opts: SpecSignoffOptions): Promise<SpecSignoffResult> {
  const author = opts.author?.trim() || 'Architect';
  const fail = (error: string): SpecSignoffResult => {
    opts.stream.markdown(`\n\n**Spec sign-off failed:** ${error}\n\n`);
    return { ok: false, approved: false, files: [], mustFix: [], summary: `Spec sign-off failed: ${error}`, error };
  };
  const defOf = opts.agentDef ?? ((name: string) => getAgentConfigs()[name]?.definition);
  if (!defOf(author)) { return fail(`there is no agent "${author}" to write the spec`); }
  // (every sign-off session must be held read-only: without the means to, nothing is prompted)
  const sm = opts.sessionManager as Partial<SessionManager>;
  if (typeof sm.markReadOnly !== 'function' || typeof sm.setCautiousMode !== 'function' || typeof sm.enforceReadOnly !== 'function') {
    return fail('the sign-off sessions cannot be held read-only, so none was started');
  }
  let fallbackPath: string | undefined;
  let current = '';
  if (opts.specPath) {
    const where = resolveSpecPath(opts.wsRoot, opts.specPath);
    if (typeof where === 'string') { return fail(where); }
    fallbackPath = where.rel;
    try { current = fs.readFileSync(where.abs, 'utf8'); } catch { /* a new spec */ }
  }
  // (the files a reply may name: only the spec asked for, or its milestone's folder)
  const resolveFile = (rel: string) => resolveSpecPath(opts.wsRoot, rel, fallbackPath);

  // Critics: the ones asked for, plus a pack's required read-only reviewer (Security), never the author
  const areas = opts.areas ?? listAreas(knowledgeDirs([opts.wsRoot]));
  const knowledge = await resolveKnowledge({ root: opts.wsRoot, areas, taskText: `${opts.request}\n${current}` }).catch(() => undefined);
  const criticNames = [...new Set([...(opts.critics?.length ? opts.critics : ['Reviewer']), ...(knowledge?.requiredReviewers ?? [])])]
    .filter(n => n !== author && defOf(n)?.readOnly === true);

  const claimed: string[] = [];
  const created: string[] = [];
  const minEffort = knowledge?.minEffort;
  const sessionFor = async (agent: string, route?: Route, effort?: string): Promise<string> => {
    const def = defOf(agent);
    const target = def && route && route.runner !== def.agent ? variantName(agent, route.runner) : agent;
    const as = claimInstance(target, n => opts.sessionManager.isAgentBusy?.(n) ?? false);
    claimed.push(as);
    const id = (await opts.sessionManager.createDetachedSession(as, opts.wsRoot)).sessionId;
    created.push(id);
    // Every sign-off session only answers (Relay writes the spec): held read-only, whatever its agent
    opts.sessionManager.markReadOnly(id);
    await opts.sessionManager.setCautiousMode(id).catch(() => undefined);
    await opts.sessionManager.enforceReadOnly(id);
    if (route?.model && typeof opts.sessionManager.setModel === 'function') { await opts.sessionManager.setModel(id, route.model).catch(() => undefined); }
    // (after the model: a model switch can change the efforts offered; never lowered)
    if (effort && typeof opts.sessionManager.getSession === 'function') { await raiseEffort(opts.sessionManager, id, effort, agent); }
    return id;
  };
  let round = 0;
  const turn = async (sessionId: string, agent: string, description: string, prompt: string, modelName?: string): Promise<TurnOutcome> => {
    opts.autoApprove?.(sessionId);
    opts.takeSubmittedResult?.(sessionId);
    const blockId = hasSubagentParts() && typeof (opts.stream as { push?: unknown }).push === 'function' ? `signoff-${crypto.randomUUID()}` : undefined;
    const block: SubagentState = { agentName: agent, description, prompt: firstLine(opts.request, 200), modelName, done: false };
    if (blockId) { pushSubagent(opts.stream, blockId, block, false); } else { opts.stream.markdown(`\n\n#### ↳ ${agent} · ${description}${modelName ? ` · ${modelName}` : ''}\n\n`); }
    const req = {
      prompt, command: undefined, references: [], toolReferences: [], toolInvocationToken: opts.toolInvocationToken,
      sessionResource: opts.sessionResource, model: undefined, id: crypto.randomUUID(),
    } as unknown as vscode.ChatRequest;
    const res = await opts.runTurn(sessionId, req, opts.stream, opts.token, { subagentId: blockId, trace: { ...opts.trace, kind: 'review-loop', round } });
    const outcome: TurnOutcome = (res.metadata as { outcome?: TurnOutcome } | undefined)?.outcome ?? { text: '', changedFiles: [] };
    if (blockId) { pushSubagent(opts.stream, blockId, { ...block, result: outcome.error ? `failed: ${outcome.error}` : outcome.text || '(no message)', done: true, isError: !!outcome.error }, true); }
    return outcome;
  };

  /** The effort a sign-off session runs at: its planned one, else the agent's raised to the packs' floor. */
  const effortOf = (agent: string, planned?: PlannedRouteChoice) => planned?.effort ?? effortAtLeast(defOf(agent)?.effort, minEffort);
  /**
   * A sign-off turn on its planned route, then, when a usage limit stops it mid-turn, on the
   * agent's other routes not known to be used up (a fresh read-only session each). A real quota
   * skip is told once (`notice`); a route picked on purpose shows only in the block's header.
   * `prompt` may depend on the attempt: a retry runs in a fresh session that has seen nothing yet.
   */
  const routedTurn = async (agent: string, planned: PlannedRouteChoice | undefined, sessionId: string, description: string, prompt: string | ((attempt: number) => string), notice: boolean): Promise<{ outcome: TurnOutcome; sessionId: string; route?: Route }> => {
    const def = defOf(agent);
    const ownRunner = def?.agent ?? '';
    const text = notice && planned ? describeSkip(agent, planned, ownRunner, { suppressPureReorder: true }) : '';
    if (text) { opts.stream.markdown(`\n\n${text}\n\n`); }
    const routes = def && planned && opts.quota ? executionRoutes(opts.quota.routes(def), planned) : [];
    let sid = sessionId;
    const ran = await runWithRateLimitRetry<TurnOutcome>(routes, async (route, attempt) => {
      if (attempt > 0) { sid = await sessionFor(agent, route, effortAtLeast(def?.effort, minEffort)); }
      const label = formatSessionModelLabel(opts.sessionManager, sid, def, attempt === 0 ? planned?.reason : undefined, route ?? planned?.route);
      return turn(sid, agent, description, typeof prompt === 'string' ? prompt : prompt(attempt), label);
    }, {
      cancelled: () => opts.token.isCancellationRequested,
      onRetry: route => opts.stream.markdown(`\n\n_${agent} hit a usage limit; retrying on **${routeLabel(route, ownRunner)}**._\n\n`),
    });
    return { outcome: ran.outcome, sessionId: sid, route: ran.route };
  };

  try {
    // 1. The author's draft
    round = 1;
    const authorDef = defOf(author)!;
    // (quota-aware like any hand-off: a used-up model moves to the author's fallbacks)
    const authorPlanned = opts.quota ? opts.quota.plan(authorDef, { minEffort }) : undefined;
    let authorRoute: Route = authorPlanned?.route ?? { runner: authorDef.agent, ...(authorDef.model ? { model: authorDef.model } : {}) };
    let authorSession = await sessionFor(author, authorPlanned?.route, effortOf(author, authorPlanned));
    const draftPrompt = [
      `${opts.pinned ?? ''}${opts.steer?.() ?? ''}You are writing a spec for sign-off before any code is written.`,
      '', `The request:\n${opts.request || '(none given)'}`,
      ...(fallbackPath ? ['', `The spec file: \`${fallbackPath}\`${current ? ` (its current text below)\n\n\`\`\`\`markdown\n${current}\n\`\`\`\`` : ' (new)'}`] : []),
      '', FILE_FORMAT,
    ].join('\n');
    const draftRan = await routedTurn(author, authorPlanned, authorSession, 'Draft spec', draftPrompt, true);
    const drafted = draftRan.outcome;
    authorSession = draftRan.sessionId;
    if (draftRan.route) { authorRoute = draftRan.route; }
    if (opts.token.isCancellationRequested) { return { ok: false, approved: false, files: [], mustFix: [], summary: 'Spec sign-off stopped.' }; }
    if (drafted.error) { return fail(`${author}: ${drafted.error}`); }
    let files = parseSpecFiles(drafted.text, fallbackPath);
    if (!files.length) { return fail(`${author} gave no spec file in its reply (a \`File: <path>\` line and a fenced block)`); }
    for (const f of files) {
      const where = resolveFile(f.path);
      if (typeof where === 'string') { return fail(where); }
      f.path = where.rel;
    }

    // 2. One objection round: every critic at once, read-only
    const shown = (fs_: SpecFile[]) => fs_.map(f => `File: ${f.path}\n\`\`\`\`markdown\n${f.text}\`\`\`\``).join('\n\n');
    const criticPrompt = [
      `${opts.pinned ?? ''}Review this spec draft before any code is written. This session is strictly read-only: do NOT run tests, compilers or any shell command; read files with read tools only.`,
      'Raise what would make the build wrong, unsafe, untestable or out of scope. Mark each finding `must-fix` (blocks sign-off) or `nit`.',
      'Call `submit_result` with `kind: "review"`, `verdict: "approved" | "changes-needed"`, `summary` and `findings` (with `severity`),',
      'OR end your reply with "VERDICT: APPROVED", or "VERDICT: CHANGES NEEDED" followed by findings as `- [must-fix] …` / `- [nit] …` lines.',
      '', `The request:\n${opts.request || '(none given)'}`, '', shown(files),
    ].join('\n');
    type Review = { name: string; sid: string; planned?: PlannedRouteChoice; verdict: 'approved' | 'changes-needed'; summary: string; mustFix: LedgerFinding[] };
    const judge = async (name: string, planned: PlannedRouteChoice | undefined, firstSid: string, description: string, prompt: string, notice: boolean): Promise<Review> => {
      const ran = await routedTurn(name, planned, firstSid, description, prompt, notice);
      const out = ran.outcome;
      const sid = ran.sessionId;
      const submitted = opts.takeSubmittedResult?.(sid);
      const verdict: 'approved' | 'changes-needed' = out.error ? 'changes-needed' : submitted?.verdict
        ?? (/VERDICT:\s*APPROVED/i.test(out.text) && !/VERDICT:\s*CHANGES NEEDED/i.test(out.text) ? 'approved' : 'changes-needed');
      const findings = submitted?.findings?.length ? submitted.findings : textFindings(out.text);
      const summary = submitted?.summary || firstLine(out.text, 200);
      return { name, sid, planned, verdict, summary, mustFix: out.error ? [{ severity: 'must-fix' as const, message: `${name} could not review: ${out.error}` }] : mustFixOf(verdict, findings, summary) };
    };
    /** Signed off by the critics only when there were some and every one approved, with nothing must-fix. */
    const allApproved = (rs: Review[]) => rs.length > 0 && rs.every(r => r.verdict === 'approved' && !r.mustFix.length);
    const openOf = (rs: Review[]) => rs.flatMap(r => r.mustFix.map(f => ({ ...f, message: `${r.name}: ${f.message}` })));
    let reviews: Review[] = await Promise.all(criticNames.map(async name => {
      const def = defOf(name);
      const planned = def && opts.quota ? opts.quota.plan(def, { diverseFrom: authorRoute, minEffort }) : undefined;
      const sid = await sessionFor(name, planned?.route, effortOf(name, planned));
      return judge(name, planned, sid, 'Spec objections', criticPrompt, true);
    }));
    if (opts.token.isCancellationRequested) { return { ok: false, approved: false, files: [], mustFix: [], summary: 'Spec sign-off stopped.' }; }
    let mustFix = openOf(reviews);
    traceEvent('loop.round', { ...traceFields(opts.trace), kind: 'signoff', round, checkPassed: null, criticVerdict: mustFix.length ? 'changes-needed' : 'approved', findingsCount: mustFix.length });

    // 3. One revision round for must-fix objections, then one re-check by the same critics.
    //    The author's own "UNRESOLVED: none" never signs a spec off: only the critics or the user do.
    if (mustFix.length) {
      round = 2;
      opts.stream.markdown(`\n\n_Spec sign-off: ${mustFix.length} must-fix objection${mustFix.length === 1 ? '' : 's'}; ${author} revises once._\n\n`);
      const revisePrompt = [
        `${opts.steer?.() ?? ''}The critics raised must-fix objections to your spec. Revise it once to address them.`,
        '', findingLines(mustFix),
        '', FILE_FORMAT,
        'End your reply with one line: "UNRESOLVED: none" when every must-fix objection is addressed, else "UNRESOLVED:" followed by those you did not address and why.',
      ].join('\n');
      // (on the author's session the draft is in context; a fallback session after a usage limit has
      // seen nothing, so it gets the request and the draft too. The route the draft ran on comes first.)
      const revisePlanned = authorPlanned ? { ...authorPlanned, route: authorRoute, reason: undefined } : undefined;
      const fallbackRevisePrompt = [
        `${opts.pinned ?? ''}You wrote the spec draft below for sign-off before any code is written.`,
        '', `The request:\n${opts.request || '(none given)'}`, '', shown(files), '', revisePrompt,
      ].join('\n');
      const reviseRan = await routedTurn(author, revisePlanned, authorSession, 'Revise spec', attempt => (attempt === 0 ? revisePrompt : fallbackRevisePrompt), false);
      const revised = reviseRan.outcome;
      authorSession = reviseRan.sessionId;
      if (reviseRan.route) { authorRoute = reviseRan.route; }
      if (opts.token.isCancellationRequested) { return { ok: false, approved: false, files: [], mustFix, summary: 'Spec sign-off stopped.' }; }
      if (revised.error) { return fail(`${author}: ${revised.error}`); }
      const next = parseSpecFiles(revised.text, fallbackPath ?? (files.length === 1 ? files[0].path : undefined));
      for (const f of next) {
        const where = resolveFile(f.path);
        if (typeof where === 'string') { return fail(where); }
        f.path = where.rel;
      }
      if (next.length) { files = [...files.filter(f => !next.some(n => n.path === f.path)), ...next]; }
      const authorSays = /^\s*UNRESOLVED:\s*(.*)$/im.exec(revised.text)?.[1]?.trim();
      round = 3;
      const recheckPrompt = [
        `${opts.pinned ?? ''}${author} revised the spec after your objections. Check the revised text once. This session is strictly read-only: do NOT run tests, compilers or any shell command.`,
        'Approve only when every must-fix objection is resolved in the text itself (not just claimed). Answer the same way as before:',
        '`submit_result` with `kind: "review"`, `verdict` and `findings`, OR "VERDICT: APPROVED" / "VERDICT: CHANGES NEEDED" with `- [must-fix] …` lines.',
        '', 'The objections:', findingLines(mustFix),
        ...(authorSays ? ['', `${author} says unresolved: ${firstLine(authorSays, 300)}`] : []),
        '', shown(files),
      ].join('\n');
      reviews = await Promise.all(reviews.map(r => judge(r.name, r.planned, r.sid, 'Spec re-check', recheckPrompt, false)));
      if (opts.token.isCancellationRequested) { return { ok: false, approved: false, files: [], mustFix, summary: 'Spec sign-off stopped.' }; }
      mustFix = openOf(reviews);
      traceEvent('loop.round', { ...traceFields(opts.trace), kind: 'signoff', round, checkPassed: null, criticVerdict: allApproved(reviews) ? 'approved' : 'changes-needed', findingsCount: mustFix.length });
    }

    // 4. Open must-fix objections: the user decides
    let by: SpecSignoffResult['by'] = 'critics';
    if (!allApproved(reviews)) {
      const what = files.map(f => `\`${f.path}\``).join(', ');
      const ask = !reviews.length
        ? `**Spec sign-off: no critic could review** ${what} (none is configured as a read-only agent). Approve the spec as ${author} wrote it, or cancel.`
        : `**Spec sign-off: the critics did not approve** ${what}${mustFix.length ? `; must-fix objections still open:\n\n${findingLines(mustFix)}` : '.'}\n\nApprove the spec as it is, or cancel.`;
      const yes = opts.confirm ? await opts.confirm(ask).catch(() => false) : false;
      if (!yes) {
        for (const f of files) { traceEvent('spec.signoff', { ...traceFields(opts.trace), decision: 'cancelled', spec: f.path, by: 'user', mustFix: mustFix.length }); }
        opts.stream.markdown('\n\n_Spec not signed off: nothing was written._\n\n');
        return { ok: true, approved: false, files: files.map(f => f.path), mustFix, summary: `Spec not signed off (${reviews.length ? `${mustFix.length} must-fix objection(s) open` : 'no critic reviewed it'}). Nothing was written.${mustFix.length ? `\n\n${findingLines(mustFix)}` : ''}` };
      }
      by = 'user';
    }

    // 5. The engine writes the approved files, slice specs stamped with agreed-hash
    const written: string[] = [];
    for (const f of files) {
      const where = resolveFile(f.path);
      if (typeof where === 'string') { return fail(where); }
      const text = isRoadmapFile(where.rel) ? f.text : stampAgreedHash(f.text);
      const failed = writeSpecFile(opts.wsRoot, where.rel, where.abs, text);
      if (failed) { return fail(failed); }
      written.push(where.rel);
      if (!isRoadmapFile(where.rel)) { traceEvent('spec.signoff', { ...traceFields(opts.trace), decision: 'approved', spec: where.rel, by, mustFix: mustFix.length }); }
    }
    log(`spec sign-off: ${written.join(', ')} approved by ${by}`);
    opts.ledger?.append({
      kind: 'design', author, round, summary: `Spec signed off (${by}): ${written.join(', ')}`,
      body: files.map(f => `File: ${f.path}\n\n${f.text}`).join('\n\n'), files: written,
      verdict: 'approved', ...(mustFix.length ? { findings: mustFix } : {}),
    });
    opts.stream.markdown(`\n\n_Spec signed off (${by === 'user' ? 'by you' : 'by the critics'}): ${written.map(f => `\`${f}\``).join(', ')}._\n\n`);
    return {
      ok: true, approved: true, by, files: written, mustFix,
      summary: [`Status: signed off (${by})`, `Files written: ${written.join(', ')}`, `Critics: ${reviews.map(r => `${r.name} → ${r.verdict}`).join('; ') || 'none'}`,
        ...(mustFix.length ? ['', 'Approved with open objections:', findingLines(mustFix)] : [])].join('\n'),
    };
  } finally {
    claimed.forEach(releaseInstance);
    for (const id of created) { void opts.sessionManager.closeSession?.(id); }
  }
}
