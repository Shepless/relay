import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type * as vscode from 'vscode';

import type { SessionManager } from '../core/SessionManager';
import type { ChatTurnRunner, TurnOutcome } from '../chat/RelayChatParticipant';
import { hasSubagentParts, pushSubagent, type SubagentState } from '../chat/proposed';
import { claimInstance, getAgentConfigs, releaseInstance, variantName } from '../config/AgentConfig';
import type { AgentDefinition } from '../team/AgentDefinitions';
import { knowledgeDirs, listAreas, type KnowledgeArea } from '../team/Knowledge';
import { formatResolvedKnowledge, resolveKnowledge, type KnowledgeResolution, type ResolvedPack } from '../team/KnowledgeResolver';
import { checkLibrarian, type LibrarianReport } from '../team/Librarian';
import { describeSkip, effortAtLeast, executionRoutes, formatSessionModelLabel, routeLabel, runWithRateLimitRetry, type PlannedRouteChoice, type Route, type Thoroughness } from '../team/ModelRouting';
import type { QuotaRouter } from '../team/QuotaRouter';
import { firstLine } from '../protocol/ToolNames';
import { log } from '../utils/Logger';
import { traceEvent, traceFields, type TurnTrace } from '../trace/Trace';
import { resolveProjectCheck, runProjectCheck, type ProjectCheckResult } from './ProjectCheck';
import { RunLedger, RunLedgerStore, RunSessionRegistry, type LedgerFinding, type LedgerItem } from './RunLedger';
import type { GateCards } from './WorkflowRunner';

const execFileAsync = promisify(execFile);

export interface ReviewLoopStepProgress {
  round: number;
  maxRounds: number;
  phase: 'generate' | 'check' | 'critic' | 'gate' | 'done';
  agent?: string;
  detail?: string;
}

export interface ReviewLoopOptions {
  task: string;
  generator?: string;
  critic?: string;
  maxRounds?: number;
  checkCommand?: string;
  thoroughness?: Thoroughness;
  cwd?: string;
  stageName?: string;
  sessionManager: SessionManager;
  runTurn: ChatTurnRunner;
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  ledger?: RunLedger;
  registry?: RunSessionRegistry;
  quota?: QuotaRouter;
  gates?: GateCards;
  takeSubmittedResult?: (sessionId: string) => LedgerItem | undefined;
  /**
   * Asked once before the project check's shell command first runs (the chat is not in
   * Auto-approve): false skips the check for the whole loop. Absent: the check runs.
   */
  confirmShellCheck?: (command: string) => Promise<boolean>;
  autoApprove?: (sessionId: string) => void;
  pinned?: string;
  pin?: (sessionId: string, brief: string | undefined) => void;
  areas?: KnowledgeArea[];
  toolInvocationToken?: vscode.ChatParticipantToolToken;
  sessionResource?: vscode.Uri;
  onProgress?: (p: ReviewLoopStepProgress) => void;
  onSessionLinked?: (sessionId: string, agent: string, task: string, round: number) => void;
  /** The caller's place in the work (a workflow stage, a hand-off's caller): the loop's turns add their round. */
  trace?: TurnTrace;
  /**
   * The user's steering notes waiting for this work (`<steering-note>` block, '' when none),
   * taken between rounds only: never while a generator or critic turn runs.
   */
  steer?: () => string;
}

export interface ReviewLoopCriticVerdict {
  agent: string;
  provider?: string;
  model?: string;
  verdict: 'approved' | 'changes-needed';
  summary: string;
  findings: LedgerFinding[];
  text: string;
}

export interface ReviewLoopResult {
  ok: boolean;
  approved: boolean;
  escalated: boolean;
  stopped: boolean;
  roundsUsed: number;
  changedFiles: string[];
  /**
   * Of `changedFiles`, those no generator block showed (shell edits, edits written while they
   * were reported, files only the workspace diff found): the caller's turn shows them.
   */
  unshownFiles?: string[];
  summary: string;
  lastGeneratorText: string;
  lastCheck?: { command: string; ok: boolean; output: string; durationMs: number };
  critics: ReviewLoopCriticVerdict[];
  findings: LedgerFinding[];
  librarian?: LibrarianReport;
  error?: string;
}

interface CriticSpec {
  baseAgent: string;
  def?: AgentDefinition;
  choice?: PlannedRouteChoice;
  shard: string;
}

const normPath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');

async function gitOut(cwd: string | undefined, args: string[]): Promise<string | undefined> {
  if (!cwd) { return undefined; }
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: 6000, maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch {
    return undefined;
  }
}

async function isGitRepo(cwd: string | undefined): Promise<boolean> {
  return (await gitOut(cwd, ['rev-parse', '--is-inside-work-tree']))?.trim() === 'true';
}

const splitLines = (out: string | undefined) => (out ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(normPath);

/** Tracked files that differ from `ref`, and untracked files that are not ignored. */
async function dirtyFiles(cwd: string, ref: string): Promise<{ tracked: string[]; untracked: string[] }> {
  const tracked = splitLines(await gitOut(cwd, ['diff', '--name-only', ref]));
  const untracked = splitLines(await gitOut(cwd, ['ls-files', '--others', '--exclude-standard']));
  return { tracked, untracked };
}

/** What a dirty file looks like now: `missing`, size and content hash (regular files up to 2 MB), else size and mtime. */
function fileState(cwd: string, rel: string): string {
  try {
    const full = nodePath.join(cwd, rel);
    const st = fs.lstatSync(full);
    // (only regular files up to 2 MB are read: a FIFO or a huge binary must never block the host)
    if (!st.isFile() || st.size > 2 * 1024 * 1024) { return `${st.size}:${st.mtimeMs}`; }
    return `${st.size}:${crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex')}`;
  } catch {
    return 'missing';
  }
}

/** The files already dirty before the loop, with their state, so the loop reports only what it changed. */
async function snapshotDirty(cwd: string | undefined, ref: string | undefined): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!cwd || !(await isGitRepo(cwd))) { return out; }
  const { tracked, untracked } = await dirtyFiles(cwd, ref || 'HEAD');
  for (const f of new Set([...tracked, ...untracked])) { out.set(f, fileState(cwd, f)); }
  return out;
}

/**
 * The loop's changes since `baseSha`: files dirty before the loop (`baseline`) count only when
 * the loop changed them again, and the diff the critics read covers only the loop's files.
 */
async function captureWorkspaceDiff(cwd: string | undefined, baseSha: string | undefined, baseline: ReadonlyMap<string, string> = new Map()): Promise<{ headSha?: string; diffText: string; gitFiles: string[] }> {
  if (!cwd || !(await isGitRepo(cwd))) {
    return { diffText: '', gitFiles: [] };
  }
  const headSha = (await gitOut(cwd, ['rev-parse', 'HEAD']))?.trim() || undefined;
  const ref = baseSha || 'HEAD';
  const { tracked, untracked } = await dirtyFiles(cwd, ref);
  const ours = (f: string) => !baseline.has(f) || baseline.get(f) !== fileState(cwd, f);
  // (a file dirty before the loop and reverted by it is clean now: it is the loop's change too)
  const reverted = [...baseline.keys()].filter(f => !tracked.includes(f) && !untracked.includes(f) && fileState(cwd, f) !== baseline.get(f));
  const changedTracked = tracked.filter(ours);
  const gitFiles = [...new Set([...changedTracked, ...untracked.filter(ours), ...reverted])];
  let diffText: string;
  if (!baseline.size) {
    diffText = (await gitOut(cwd, ['diff', ref])) ?? '';
  } else {
    diffText = changedTracked.length ? (await gitOut(cwd, ['diff', ref, '--', ...changedTracked])) ?? '' : '';
  }
  return { headSha, diffText, gitFiles };
}

function mergeKnowledgeResolutions(base: KnowledgeResolution, next: KnowledgeResolution): KnowledgeResolution {
  const byName = new Map<string, ResolvedPack>(base.packs.map(p => [p.area.name, { ...p, reasons: [...p.reasons], matchedSignals: [...p.matchedSignals] }]));
  for (const p of next.packs) {
    const existing = byName.get(p.area.name);
    if (!existing) {
      byName.set(p.area.name, { ...p, reasons: [...p.reasons], matchedSignals: [...p.matchedSignals] });
      continue;
    }
    for (const r of p.reasons) { if (!existing.reasons.includes(r)) { existing.reasons.push(r); } }
    for (const s of p.matchedSignals) { if (!existing.matchedSignals.includes(s)) { existing.matchedSignals.push(s); } }
    existing.score = Math.max(existing.score, p.score);
  }
  const packs = [...byName.values()];
  const minEffort = effortAtLeast(base.minEffort, next.minEffort);
  const requiredReviewers = [...new Set([...base.requiredReviewers, ...next.requiredReviewers])];
  return { packs, everyone: base.everyone, minEffort, requiredReviewers, menu: base.menu };
}

function parseVerdictFromText(text: string): 'approved' | 'changes-needed' | undefined {
  const matches = [...text.matchAll(/\**VERDICT\**\s*:\s*\**\s*(APPROVED|CHANGES[\s_-]*NEEDED)/gi)];
  const last = matches.at(-1)?.[1];
  if (!last) { return undefined; }
  return /^APPROVED$/i.test(last) ? 'approved' : 'changes-needed';
}

function firstSummaryLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => l && !/^#{1,6}\s/.test(l) && !/^\**VERDICT\**\s*:/i.test(l) && !/^[-=*_`]{3,}$/.test(l)) ?? '';
  const plain = line.replace(/^[-*>]\s+/, '').replace(/\*\*/g, '').trim();
  return plain.length > 200 ? `${plain.slice(0, 199)}…` : plain;
}

function extractFallbackFindings(text: string, summary: string): LedgerFinding[] {
  const bullets = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => /^(?:[-*]|\d+\.)\s+/.test(l) && !/\bVERDICT\s*:/i.test(l))
    .map(l => l.replace(/^(?:[-*]|\d+\.)\s+/, '').trim())
    .filter(Boolean)
    .slice(0, 12);
  if (bullets.length) {
    return bullets.map(message => ({ severity: 'must-fix' as const, message }));
  }
  return summary ? [{ severity: 'must-fix', message: summary }] : [];
}

function deduplicateFindings(findings: LedgerFinding[]): LedgerFinding[] {
  const map = new Map<string, LedgerFinding>();
  for (const f of findings) {
    const key = `${(f.file ?? '').toLowerCase()}:${f.line ?? ''}:${f.message.trim().toLowerCase().replace(/\s+/g, ' ')}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, { ...f });
    } else if (f.severity === 'must-fix' && prev.severity !== 'must-fix') {
      prev.severity = 'must-fix';
    }
  }
  return [...map.values()];
}

function canPushSubagent(stream: vscode.ChatResponseStream): boolean {
  return hasSubagentParts() && typeof (stream as Partial<vscode.ChatResponseStream>).push === 'function';
}

function emitMarkdown(stream: vscode.ChatResponseStream, md: string): void {
  if (typeof (stream as Partial<vscode.ChatResponseStream>).markdown === 'function') {
    stream.markdown(md);
  }
}

/**
 * Engine-driven Generator → ProjectCheck → Layer-4 Diff Scan → Rival-Model Critic loop.
 *
 * Runs outside the orchestrator's context window using `RunLedger` delta packets so each
 * agent session receives unseen context only, check failures bounce directly back to the
 * generator without spending a critic turn, and rival-family critics run in parallel.
 */
export async function runReviewLoop(opts: ReviewLoopOptions): Promise<ReviewLoopResult> {
  const generatorName = opts.generator?.trim() || 'Coder';
  const criticName = opts.critic?.trim() || 'Reviewer';
  const maxRounds = Math.max(1, opts.maxRounds ?? 3);
  const checkSpec = opts.checkCommand ?? 'auto';
  // Resolved once, before any agent edits the workspace: a generator must never be able to
  // choose the shell command by editing .relay/rules.md or package.json
  const resolvedCheck = checkSpec.trim().toLowerCase() === 'none' ? undefined : resolveProjectCheck(opts.cwd, checkSpec).command;
  let checkConfirmed: boolean | undefined = opts.confirmShellCheck ? undefined : true;
  const thoroughness: Thoroughness = opts.thoroughness ?? 'balanced';

  let tempLedgerDir: string | undefined;
  const ledger = opts.ledger ?? (() => {
    tempLedgerDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-review-loop-'));
    return new RunLedgerStore(tempLedgerDir).create(opts.task);
  })();

  const areas = opts.areas ?? (opts.cwd ? listAreas(knowledgeDirs([opts.cwd])) : []);
  let knowledgeRes = await resolveKnowledge({ root: opts.cwd, areas, taskText: opts.task });
  let currentMinEffort = knowledgeRes.minEffort;
  const requiredReviewerSet = new Set<string>(knowledgeRes.requiredReviewers);

  const initialGit = await isGitRepo(opts.cwd);
  const initialSha = initialGit ? (await gitOut(opts.cwd, ['rev-parse', 'HEAD']))?.trim() || undefined : undefined;
  // Files already dirty before round 1 are not the loop's: without this, every uncommitted
  // file in the repo was reported (and diffed for the critics) as changed by the loop
  const baselineDirty = initialGit ? await snapshotDirty(opts.cwd, initialSha) : new Map<string, string>();

  const loopSessions = new Map<string, string>();
  const createdSessions: string[] = [];
  const claimed: string[] = [];
  const allChangedFiles = new Set<string>();
  /**
   * Files some round changed without its generator's block showing them (a shell edit, an edit
   * written while it was reported): kept even when a later round shows a further edit of the file.
   */
  const unshownAny = new Set<string>();
  /** Files a block showed in an earlier round (the workspace diff lists them again every round). */
  const shownBefore = new Set<string>();

  const acquireSession = async (role: string, targetAgent: string, shard = 'main'): Promise<string> => {
    const localKey = `${role}\n${shard}\n${targetAgent}`;
    const local = loopSessions.get(localKey);
    if (local) { return local; }
    if (opts.ledger && opts.registry) {
      const existing = opts.registry.get(opts.ledger.runId, role, shard);
      if (existing) {
        const hasLookup = typeof opts.sessionManager.getSession === 'function';
        const info = hasLookup ? opts.sessionManager.getSession(existing) : undefined;
        if (!hasLookup || (info && (info.agentName === targetAgent || info.agentName.startsWith(`${targetAgent}#`)))) {
          loopSessions.set(localKey, existing);
          return existing;
        }
      }
    }
    const claimedAs = claimInstance(targetAgent, n => opts.sessionManager.isAgentBusy?.(n) ?? false);
    claimed.push(claimedAs);
    const created = await opts.sessionManager.createDetachedSession(claimedAs, opts.cwd);
    createdSessions.push(created.sessionId);
    loopSessions.set(localKey, created.sessionId);
    if (opts.ledger && opts.registry) {
      opts.registry.bind(opts.ledger.runId, role, created.sessionId, shard);
    }
    return created.sessionId;
  };

  const applyRouteSettings = async (sessionId: string, route: Route | undefined, effort: string | undefined): Promise<void> => {
    if (route?.model && typeof opts.sessionManager.setModel === 'function') {
      await opts.sessionManager.setModel(sessionId, route.model).catch(() => undefined);
    }
    if (effort && typeof opts.sessionManager.setOptionByCategory === 'function') {
      await opts.sessionManager.setOptionByCategory(sessionId, 'thought_level', effort).catch(() => undefined);
    }
  };

  const runAgentTurn = async (
    sessionId: string,
    agentLabel: string,
    description: string,
    prompt: string,
    modelLabel?: string,
  ): Promise<TurnOutcome> => {
    opts.autoApprove?.(sessionId);
    // (a result an earlier turn of a reused session submitted is stale: never this turn's)
    opts.takeSubmittedResult?.(sessionId);
    if (opts.pinned) { opts.pin?.(sessionId, opts.pinned); }
    const useBlock = canPushSubagent(opts.stream);
    const blockId = useBlock ? `loop-${crypto.randomUUID()}` : undefined;
    const block: SubagentState = {
      agentName: agentLabel,
      description,
      prompt: firstLine(opts.task, 200),
      modelName: modelLabel,
      done: false,
    };
    if (blockId) {
      pushSubagent(opts.stream, blockId, block, false);
    } else {
      emitMarkdown(opts.stream, `\n\n#### ↳ ${agentLabel} · ${description}${modelLabel ? ` · ${modelLabel}` : ''}\n\n`);
    }
    const req = {
      prompt,
      command: undefined,
      references: [],
      toolReferences: [],
      toolInvocationToken: opts.toolInvocationToken,
      sessionResource: opts.sessionResource,
      model: undefined,
      id: crypto.randomUUID(),
    } as unknown as vscode.ChatRequest;
    const res = await opts.runTurn(sessionId, req, opts.stream, opts.token, { subagentId: blockId, trace: { ...opts.trace, kind: 'review-loop', round } });
    const outcome: TurnOutcome = (res.metadata as { outcome?: TurnOutcome } | undefined)?.outcome ?? { text: '', changedFiles: [] };
    if (blockId) {
      pushSubagent(opts.stream, blockId, {
        ...block,
        result: outcome.error ? `failed: ${outcome.error}` : outcome.text || '(no message)',
        done: true,
        isError: !!outcome.error,
      }, true);
    }
    return outcome;
  };

  /**
   * One agent's turn on its planned route, then, when a usage limit stops it mid-turn, on its
   * other routes not known to be used up, in priority order (`executionRoutes`): the session of
   * the agent's copy on each route's runner, set to the route's model and effort. A real quota
   * skip is told in the chat; a route picked on purpose shows only in the block's header.
   * `promptFor` builds the prompt for the session that runs it (each has seen different items).
   */
  const runRouted = async (p: {
    role: string; def?: AgentDefinition; choice?: PlannedRouteChoice; shard: string;
    sessionId: string; route?: Route; description: string; linkTask: string;
    promptFor: (sessionId: string) => string;
  }): Promise<{ outcome: TurnOutcome; sessionId: string; route?: Route }> => {
    const ownRunner = p.def?.agent ?? '';
    const notice = p.choice ? describeSkip(p.role, p.choice, ownRunner, { suppressPureReorder: true }) : '';
    if (notice) { emitMarkdown(opts.stream, `\n\n${notice}\n\n`); }
    const routes = p.def && p.choice && opts.quota ? executionRoutes(opts.quota.routes(p.def), p.choice) : [];
    let sessionId = p.sessionId;
    const ran = await runWithRateLimitRetry<TurnOutcome>(routes, async (route, attempt) => {
      if (attempt > 0 && route) {
        const target = p.def && route.runner !== p.def.agent ? variantName(p.role, route.runner) : p.role;
        sessionId = await acquireSession(p.role, target, p.shard);
        await applyRouteSettings(sessionId, route, effortAtLeast(p.def?.effort, currentMinEffort));
        opts.onSessionLinked?.(sessionId, p.role, p.linkTask, round);
      }
      const label = formatSessionModelLabel(opts.sessionManager, sessionId, p.def, attempt === 0 ? p.choice?.reason : undefined, route ?? p.route);
      return runAgentTurn(sessionId, p.role, p.description, p.promptFor(sessionId), label);
    }, {
      cancelled: () => opts.token.isCancellationRequested,
      onRetry: route => emitMarkdown(opts.stream, `\n\n_${p.role} hit a usage limit; retrying on **${routeLabel(route, ownRunner)}**._\n\n`),
    });
    return { outcome: ran.outcome, sessionId, route: ran.route ?? p.route };
  };

  let round = 0;
  let failures = 0;
  let approved = false;
  let escalated = false;
  let stopped = false;
  let error: string | undefined;
  let lastGeneratorText = '';
  let lastCheck: ReviewLoopResult['lastCheck'];
  let latestCritics: ReviewLoopCriticVerdict[] = [];
  let latestFindings: LedgerFinding[] = [];
  let pendingFeedback: string | undefined;
  /** A steering note that came after the last round could use it: reported in the summary. */
  let unusedSteering = '';
  /** One `loop.round` event per round that reached a decision (check failed, or critics answered). */
  const traceRound = (checkPassed: boolean | null, criticVerdict: string | null, findingsCount: number) =>
    traceEvent('loop.round', { ...traceFields(opts.trace), kind: 'review-loop', round, checkPassed, criticVerdict, findingsCount });

  try {
    while (!approved) {
      if (opts.token.isCancellationRequested) {
        stopped = true;
        break;
      }
      round++;
      const configs = getAgentConfigs();
      const genDef = configs[generatorName]?.definition;
      const genChoice = genDef && opts.quota
        ? opts.quota.plan(genDef, { thoroughness, minEffort: currentMinEffort })
        : undefined;
      let genRoute: Route | undefined = genChoice?.route ?? (genDef ? { runner: genDef.agent, model: genDef.model } : undefined);
      const genTarget = genDef && genRoute && genRoute.runner !== genDef.agent
        ? variantName(generatorName, genRoute.runner)
        : generatorName;
      const genEffort = genChoice?.effort ?? effortAtLeast(genDef?.effort, currentMinEffort);

      opts.onProgress?.({ round, maxRounds, phase: 'generate', agent: generatorName });
      let genSessionId = await acquireSession(generatorName, genTarget, 'main');
      await applyRouteSettings(genSessionId, genRoute, genEffort);
      opts.onSessionLinked?.(genSessionId, generatorName, opts.task, round);

      const allPackNames = knowledgeRes.packs.map(p => p.area.name);
      const genJob = round === 1
        ? `Implement the requested task cleanly and completely. When done, briefly summarize what you changed (or call submit_result).\n\nTask:\n${opts.task}`
        : `Fix every failure and review finding from round ${round - 1} without breaking existing behavior. Summarize your fixes when done.`;
      const feedback = pendingFeedback;
      pendingFeedback = undefined;
      // (between rounds: the user's note goes first, so it reads as the newest instruction)
      const steering = opts.steer?.() ?? '';
      // (per session: one on a fallback route has not seen what the first one was sent)
      const genPromptFor = (sid: string) => {
        const unseenGenNames = ledger.unseenKnowledgeAreas(sid, allPackNames);
        const genKnowledge = unseenGenNames.length
          ? formatResolvedKnowledge({ ...knowledgeRes, packs: knowledgeRes.packs.filter(p => unseenGenNames.includes(p.area.name)) }, { role: 'builder' })
          : '';
        const genPacket = ledger.contextPacket({
          sessionId: sid,
          job: genJob,
          feedback,
          resolvedKnowledgeText: genKnowledge,
          knowledgeAreaNames: unseenGenNames,
        });
        return `${opts.pinned ?? ''}${steering}${genPacket}`;
      };
      log(`reviewLoop: round ${round}/${maxRounds} generator ${generatorName} (${genTarget})`);

      const genRan = await runRouted({
        role: generatorName, def: genDef, choice: genChoice, shard: 'main', sessionId: genSessionId, route: genRoute,
        description: `Round ${round} · generate`, linkTask: opts.task, promptFor: genPromptFor,
      });
      const genOutcome = genRan.outcome;
      genSessionId = genRan.sessionId;
      genRoute = genRan.route;
      if (opts.token.isCancellationRequested) {
        stopped = true;
        break;
      }
      if (genOutcome.error) {
        error = genOutcome.error;
        break;
      }
      lastGeneratorText = genOutcome.text ?? '';
      const genSubmitted = opts.takeSubmittedResult?.(genSessionId);

      // Capture changed files & workspace diff
      const { headSha, diffText, gitFiles } = await captureWorkspaceDiff(opts.cwd, initialSha, baselineDirty);
      const relOf = (p: string) => {
        if (opts.cwd && nodePath.isAbsolute(p)) {
          const rel = normPath(nodePath.relative(opts.cwd, p));
          if (!rel.startsWith('..')) { return rel; }
        }
        return normPath(p);
      };
      const outcomeRelFiles = (genOutcome.changedFiles ?? []).map(relOf);
      // (measured files only: what an agent says it changed is not evidence)
      const roundFiles = [...new Set([...outcomeRelFiles, ...gitFiles])];
      roundFiles.forEach(f => allChangedFiles.add(f));
      // (without a block of its own the generator's turn showed its files itself, as a chat turn does)
      if (genOutcome.unshownFiles !== undefined) {
        const unshownRel = new Set(genOutcome.unshownFiles.map(relOf));
        const shownThisRound = new Set(outcomeRelFiles.filter(f => !unshownRel.has(f)));
        // (the generator's own unshown files, and new ones only the workspace diff found)
        unshownRel.forEach(f => unshownAny.add(f));
        roundFiles.filter(f => !shownThisRound.has(f) && !shownBefore.has(f)).forEach(f => unshownAny.add(f));
        shownThisRound.forEach(f => shownBefore.add(f));
      }

      const diffSummary = genSubmitted?.summary
        || firstSummaryLine(lastGeneratorText)
        || (roundFiles.length ? `Updated ${roundFiles.join(', ')}` : `Round ${round} implementation`);
      if (!genSubmitted || !ledger.getItem(genSubmitted.id)) {
        ledger.append({
          kind: 'diff',
          author: generatorName,
          stage: opts.stageName,
          round,
          summary: diffSummary,
          body: diffText || lastGeneratorText || diffSummary,
          files: roundFiles,
          baseSha: initialSha?.slice(0, 8),
          headSha: headSha?.slice(0, 8),
        });
      }

      // 1. ProjectCheck FIRST — bounce straight back to Generator on failure without calling any critic
      let checkRanAndPassed = false;
      if (resolvedCheck && checkConfirmed === undefined) {
        checkConfirmed = await opts.confirmShellCheck!(resolvedCheck).catch(() => false);
        if (opts.token.isCancellationRequested) { stopped = true; break; }
        if (!checkConfirmed) {
          ledger.append({ kind: 'check', author: 'ProjectCheck', stage: opts.stageName, round, summary: `${resolvedCheck} (skipped by the user)`, body: 'The user did not allow the project check to run.' });
          emitMarkdown(opts.stream, `\n\n_Project check \`${resolvedCheck}\` skipped: not allowed._\n\n`);
        }
      }
      if (resolvedCheck && checkConfirmed) {
        const checkCmd = resolvedCheck;
        opts.onProgress?.({ round, maxRounds, phase: 'check', detail: checkCmd });
        emitMarkdown(opts.stream, `\n\n_Checking (round ${round}): \`${checkCmd}\`…_\n\n`);
        const check: ProjectCheckResult = await runProjectCheck(checkCmd, opts.cwd, opts.token);
        if (opts.token.isCancellationRequested) {
          stopped = true;
          break;
        }
        lastCheck = { command: checkCmd, ...check };
        ledger.append({
          kind: 'check',
          author: 'ProjectCheck',
          stage: opts.stageName,
          round,
          summary: `${checkCmd} (${check.ok ? 'passed' : 'failed'})`,
          body: check.output || (check.ok ? 'Passed.' : 'Check failed with no output.'),
          passed: check.ok,
        });
        emitMarkdown(opts.stream, check.ok
          ? '_Check passed._\n\n'
          : `_Check failed:_\n\n\`\`\`\n${check.output}\n\`\`\`\n\n`);

        if (!check.ok) {
          const checkWhy = `Project check \`${checkCmd}\` failed:\n\n${check.output}`;
          traceRound(false, null, 0);
          failures++;
          if (failures < maxRounds) {
            pendingFeedback = checkWhy;
            continue;
          }
          if (opts.gates) {
            opts.onProgress?.({ round, maxRounds, phase: 'gate', detail: 'check failed' });
            const decision = await opts.gates.ask(
              opts.stream,
              opts.token,
              `**Review loop stuck at round ${round}**: \`${checkCmd}\` is still failing. Approve it anyway, send it back with a note, or stop.`,
              'Approve anyway',
            );
            escalated = true;
            if (decision.action === 'approve') { approved = true; break; }
            if (decision.action === 'stop') { stopped = true; break; }
            failures = 0;
            pendingFeedback = decision.note.trim() ? `${decision.note.trim()}\n\n${checkWhy}` : checkWhy;
            continue;
          }
          escalated = true;
          break;
        }
        checkRanAndPassed = true;
      }

      // 2. Layer-4 Diff Scan on newly touched files & identifiers
      if (areas.length > 0 && (diffText || allChangedFiles.size > 0)) {
        const diffRes = await resolveKnowledge({
          root: opts.cwd,
          areas,
          taskText: opts.task,
          candidateFiles: [...allChangedFiles],
          diffText,
        });
        knowledgeRes = mergeKnowledgeResolutions(knowledgeRes, diffRes);
        currentMinEffort = knowledgeRes.minEffort;
        diffRes.requiredReviewers.forEach(r => requiredReviewerSet.add(r));
      }

      // 3. Fast-tier shortcut: if check ran & passed and no pack requires human/specialist review, approve immediately
      if (thoroughness === 'fast' && checkRanAndPassed && requiredReviewerSet.size === 0) {
        approved = true;
        latestCritics = [];
        latestFindings = [];
        traceRound(true, 'skipped', 0);
        emitMarkdown(opts.stream, '_Fast mode: project check passed; approved without critic turn._\n\n');
        break;
      }

      // 4. Plan critic route(s) + required domain/security reviewers
      const criticDef = configs[criticName]?.definition;
      const criticSpecs: CriticSpec[] = [];
      if (thoroughness === 'fast') {
        const fastChoice = criticDef && opts.quota
          ? opts.quota.plan(criticDef, { tier: 'fast', thoroughness: 'fast', minEffort: currentMinEffort })
          : undefined;
        criticSpecs.push({ baseAgent: criticName, def: criticDef, choice: fastChoice, shard: 'main' });
      } else if (criticDef && opts.quota) {
        const ensemble = opts.quota.planCriticEnsemble(criticDef, genRoute, thoroughness, currentMinEffort);
        ensemble.forEach((choice, idx) => {
          criticSpecs.push({ baseAgent: criticName, def: criticDef, choice, shard: idx === 0 ? 'main' : `ensemble-${idx + 1}` });
        });
      } else {
        criticSpecs.push({ baseAgent: criticName, def: criticDef, shard: 'main' });
      }

      for (const reqAgent of requiredReviewerSet) {
        if (reqAgent === criticName || reqAgent === generatorName) { continue; }
        const reqDef = configs[reqAgent]?.definition;
        // (a pack names its reviewer: only a read-only agent is run that way, never a writable one)
        if (reqDef?.readOnly !== true) {
          log(`reviewLoop: required reviewer ${reqAgent} skipped (not a read-only agent)`);
          continue;
        }
        const reqChoice = reqDef && opts.quota
          ? opts.quota.plan(reqDef, { thoroughness, diverseFrom: genRoute, minEffort: currentMinEffort })
          : undefined;
        criticSpecs.push({ baseAgent: reqAgent, def: reqDef, choice: reqChoice, shard: 'required' });
      }

      // Prepare sessions and delta packets synchronously before parallel critic execution
      const preparedCritics = await Promise.all(criticSpecs.map(async spec => {
        const route = spec.choice?.route ?? (spec.def ? { runner: spec.def.agent, model: spec.def.model } : undefined);
        const targetAgent = spec.def && route && route.runner !== spec.def.agent
          ? variantName(spec.baseAgent, route.runner)
          : spec.baseAgent;
        const effort = spec.choice?.effort ?? effortAtLeast(spec.def?.effort, currentMinEffort);
        const sessionId = await acquireSession(spec.baseAgent, targetAgent, spec.shard);
        await applyRouteSettings(sessionId, route, effort);
        opts.onSessionLinked?.(sessionId, spec.baseAgent, `Review: ${opts.task}`, round);
        return { spec, route, targetAgent, sessionId };
      }));

      const criticPromptFor = (sessionId: string) => {
        const packNames = knowledgeRes.packs.map(p => p.area.name);
        const unseenNames = ledger.unseenKnowledgeAreas(sessionId, packNames);
        const criticKnowledge = unseenNames.length
          ? formatResolvedKnowledge({ ...knowledgeRes, packs: knowledgeRes.packs.filter(p => unseenNames.includes(p.area.name)) }, { role: 'critic' })
          : '';
        const criticJob = [
          'Review the latest implementation for correctness, edge cases, regressions, and adherence to project conventions. Do not modify files.',
          checkRanAndPassed && resolvedCheck
            ? `Relay already ran the project check (\`${resolvedCheck}\`) for this round and it passed. This session is strictly read-only: do NOT run tests, compilers, builds or any shell command; inspect the diff and files with read tools only.`
            : 'This session is strictly read-only: do NOT run tests, compilers, builds or any shell command; inspect the diff and files with read tools only.',
          'Either call `submit_result` with `kind: "review"`, `verdict: "approved" | "changes-needed"`, `summary`, and `findings`,',
          'OR end your reply with one line: "VERDICT: APPROVED" when it is ready, or "VERDICT: CHANGES NEEDED" followed by specific actionable findings.',
        ].join('\n');
        const packet = ledger.contextPacket({
          sessionId,
          job: criticJob,
          inlineKinds: ['scope', 'design', 'diff', 'check'],
          resolvedKnowledgeText: criticKnowledge,
          knowledgeAreaNames: unseenNames,
        });
        return `${opts.pinned ?? ''}${packet}`;
      };
      const criticJobsWithPrompts = preparedCritics.map(item => ({ ...item, prompt: criticPromptFor(item.sessionId) }));

      opts.onProgress?.({
        round,
        maxRounds,
        phase: 'critic',
        agent: criticJobsWithPrompts.map(c => c.spec.baseAgent).join(', '),
      });

      // Execute all critics in parallel (critics are read-only)
      const criticOutcomes = await Promise.all(criticJobsWithPrompts.map(async c => {
        const label = c.spec.choice?.provider && criticJobsWithPrompts.length > 1
          ? `${c.spec.baseAgent} (${c.spec.choice.provider})`
          : c.spec.baseAgent;
        log(`reviewLoop: round ${round}/${maxRounds} critic ${label} (${c.targetAgent})`);
        const ran = await runRouted({
          role: c.spec.baseAgent, def: c.spec.def, choice: c.spec.choice, shard: c.spec.shard, sessionId: c.sessionId, route: c.route,
          description: `Round ${round} · review`, linkTask: `Review: ${opts.task}`,
          // (the prompt built before the critics ran for the first session; a fallback's is its own)
          promptFor: sid => (sid === c.sessionId ? c.prompt : criticPromptFor(sid)),
        });
        const submitted = opts.takeSubmittedResult?.(ran.sessionId);
        return { ...c, sessionId: ran.sessionId, route: ran.route, label, outcome: ran.outcome, submitted };
      }));

      if (opts.token.isCancellationRequested) {
        stopped = true;
        break;
      }
      const criticError = criticOutcomes.find(c => c.outcome.error);
      if (criticError?.outcome.error) {
        error = `${criticError.spec.baseAgent}: ${criticError.outcome.error}`;
        break;
      }

      // Record critic results into ledger in deterministic order and evaluate verdicts
      const roundCritics: ReviewLoopCriticVerdict[] = [];
      for (const c of criticOutcomes) {
        const text = c.outcome.text ?? '';
        const verdict: 'approved' | 'changes-needed' = c.submitted?.verdict
          ?? parseVerdictFromText(text)
          ?? 'changes-needed';
        const summary = c.submitted?.summary
          || firstSummaryLine(text)
          || (verdict === 'approved' ? 'Approved.' : 'Changes needed.');
        const findings: LedgerFinding[] = c.submitted?.findings?.length
          ? c.submitted.findings
          : verdict === 'changes-needed'
            ? extractFallbackFindings(text, summary)
            : [];

        if (!c.submitted || !ledger.getItem(c.submitted.id)) {
          ledger.append({
            kind: 'review',
            author: c.label,
            stage: opts.stageName,
            round,
            summary,
            body: text || summary,
            verdict,
            findings,
          });
        }
        roundCritics.push({
          agent: c.label,
          provider: c.spec.choice?.provider,
          model: c.route?.model,
          verdict,
          summary,
          findings,
          text,
        });
      }

      latestCritics = roundCritics;
      latestFindings = deduplicateFindings(roundCritics.flatMap(c => c.findings));
      traceRound(resolvedCheck && checkConfirmed ? checkRanAndPassed : null,
        roundCritics.every(c => c.verdict === 'approved') ? 'approved' : 'changes-needed', latestFindings.length);

      if (roundCritics.every(c => c.verdict === 'approved')) {
        // A steering note that arrived during the round: one more pass for it when a round
        // is left (checked and reviewed like any other), else it is reported with the result
        const late = opts.steer?.() ?? '';
        if (late && round < maxRounds) {
          emitMarkdown(opts.stream, `\n\n_Approved in round ${round}, but a steering note arrived: one more round for it._\n\n`);
          pendingFeedback = late;
          continue;
        }
        if (late) { unusedSteering = late; }
        approved = true;
        emitMarkdown(opts.stream, `\n\n_Review loop approved in round ${round} (${roundCritics.map(c => c.agent).join(', ')})._\n\n`);
        break;
      }

      const whyText = roundCritics
        .filter(c => c.verdict !== 'approved')
        .map(c => {
          const findingLines = c.findings.length
            ? c.findings.map(f => `- ${f.severity ? `[${f.severity}] ` : ''}${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}: ` : ''}${f.message}`).join('\n')
            : c.text || c.summary;
          return `### ${c.agent}\n${findingLines}`;
        })
        .join('\n\n');

      emitMarkdown(opts.stream, `\n\n_Round ${round}: changes requested by ${roundCritics.filter(c => c.verdict !== 'approved').map(c => c.agent).join(', ')}._\n\n`);

      failures++;
      if (failures < maxRounds) {
        pendingFeedback = whyText;
        continue;
      }

      if (opts.gates) {
        opts.onProgress?.({ round, maxRounds, phase: 'gate', detail: 'changes needed' });
        const decision = await opts.gates.ask(
          opts.stream,
          opts.token,
          `**Review loop not yet approved after ${round} round${round === 1 ? '' : 's'}** (${latestFindings.length} finding${latestFindings.length === 1 ? '' : 's'} remaining). Approve it anyway, send it back with a note, or stop.`,
          'Approve anyway',
        );
        escalated = true;
        if (decision.action === 'approve') { approved = true; break; }
        if (decision.action === 'stop') { stopped = true; break; }
        failures = 0;
        pendingFeedback = decision.note.trim() ? `${decision.note.trim()}\n\n${whyText}` : whyText;
        continue;
      }

      escalated = true;
      break;
    }
  } finally {
    opts.onProgress?.({ round, maxRounds, phase: 'done' });
    claimed.forEach(releaseInstance);
    for (const sid of createdSessions) {
      opts.pin?.(sid, undefined);
      opts.registry?.forgetSession(sid);
      void opts.sessionManager.closeSession?.(sid);
    }
    if (tempLedgerDir) {
      try { fs.rmSync(tempLedgerDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  const changedFiles = [...allChangedFiles];
  const unshownFiles = changedFiles.filter(f => unshownAny.has(f));
  const librarian = await checkLibrarian({
    root: opts.cwd ?? '',
    areas,
    changedFiles,
    reviewRounds: round,
    matchedAreas: knowledgeRes.packs.map(p => p.area.name),
  }).catch(() => undefined);

  const loopSummary = buildLoopSummary({
    approved,
    escalated,
    stopped,
    error,
    roundsUsed: round,
    changedFiles,
    lastGeneratorText,
    lastCheck,
    critics: latestCritics,
    findings: latestFindings,
  });
  // (no round was left for it: the caller decides what to do with the user's note)
  const summary = unusedSteering
    ? `${loopSummary}\n\nA steering note from the user arrived after the last round and was not acted on:\n${unusedSteering.trim()}`
    : loopSummary;

  return {
    ok: !error && !stopped,
    approved,
    escalated,
    stopped,
    roundsUsed: round,
    changedFiles,
    ...(unshownFiles.length ? { unshownFiles } : {}),
    summary,
    lastGeneratorText,
    ...(lastCheck ? { lastCheck } : {}),
    critics: latestCritics,
    findings: latestFindings,
    ...(librarian ? { librarian } : {}),
    ...(error ? { error } : {}),
  };
}

function buildLoopSummary(state: {
  approved: boolean;
  escalated: boolean;
  stopped: boolean;
  error?: string;
  roundsUsed: number;
  changedFiles: string[];
  lastGeneratorText: string;
  lastCheck?: { command: string; ok: boolean; output: string; durationMs: number };
  critics: ReviewLoopCriticVerdict[];
  findings: LedgerFinding[];
}): string {
  const status = state.error ? `failed (${state.error})`
    : state.stopped ? 'stopped'
    : state.approved ? (state.escalated ? 'approved (user override)' : 'approved')
    : 'not approved (max rounds reached)';
  const lines = [
    `Status: ${status}`,
    `Rounds used: ${state.roundsUsed}`,
    `Files changed: ${state.changedFiles.length ? state.changedFiles.join(', ') : 'none'}`,
  ];
  if (state.lastCheck) {
    lines.push(`Project check (\`${state.lastCheck.command}\`): ${state.lastCheck.ok ? 'passed' : 'FAILED'}`);
  }
  if (state.critics.length) {
    lines.push(`Critics: ${state.critics.map(c => `${c.agent} → ${c.verdict}`).join('; ')}`);
  }
  if (state.findings.length && !state.approved) {
    lines.push('', 'Remaining findings:', ...state.findings.map(f => `- ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}: ` : ''}${f.message}`));
  }
  if (state.lastGeneratorText.trim()) {
    lines.push('', 'Summary:', state.lastGeneratorText.trim());
  }
  return lines.join('\n');
}
