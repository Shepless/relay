import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type * as vscode from 'vscode';

import type { SessionManager } from '../core/SessionManager';
import type { ChatTurnRunner, TurnOutcome } from '../chat/RelayChatParticipant';
import { hasSubagentParts, pushSubagent, type SubagentState } from '../chat/proposed';
import { claimInstance, getAgentConfigs, releaseInstance, variantName } from '../config/AgentConfig';
import type { QuotaRouter } from '../team/QuotaRouter';
import { formatSessionModelLabel, type Route } from '../team/ModelRouting';
import { log } from '../utils/Logger';
import { readSliceSpec } from '../roadmap/Roadmap';
import {
  acceptanceItems, checkAcceptance, MAX_EVIDENCE_PATH_LENGTH, MAX_EVIDENCE_PATHS, parseAcceptanceClaims, type AcceptanceClaim, type AcceptanceResult,
} from '../roadmap/Verification';
import { traceEvent, traceFields, type TurnTrace } from '../trace/Trace';
import { resolveProjectCheck, runProjectCheck } from './ProjectCheck';
import type { LedgerAcceptanceClaim, LedgerItem, RunLedger } from './RunLedger';

/**
 * The acceptance verifier: checks a slice spec's `## Acceptance` items after a build. The spec is
 * read only from inside the project's `.relay/`; the project check is reused from the run when
 * it is newer than the last diff, else run once (its command only ever from
 * `resolveProjectCheck`); then one read-only verifier, on a model family other than the
 * builder's, judges each item in a session of its own; `checkAcceptance` has the last word.
 * Nothing is written to the spec or the roadmap. Never throws; stops when the token fires.
 */

export type AcceptanceCheckOutcome = 'passed' | 'failed' | 'refused' | 'none';

export interface AcceptanceVerifyOptions {
  /** The slice spec, relative to `wsRoot` (inside its `.relay/`). */
  specPath: string;
  /** The working folder: the check runs here and evidence paths must be files inside it. */
  wsRoot: string;
  /** The verifier agent (default Reviewer); it must be read-only. */
  verifier?: string;
  /** The builder's route: the verifier is planned on another model family. */
  builderRoute?: Route;
  /** The run's changed files (default: the files of the ledger's diff items). */
  changedFiles?: string[];
  sessionManager: SessionManager;
  runTurn: ChatTurnRunner;
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  ledger?: RunLedger;
  quota?: QuotaRouter;
  takeSubmittedResult?: (sessionId: string) => LedgerItem | undefined;
  /** Asked before the project check runs (the chat is not in Auto-approve): false refuses it. Absent: it runs. */
  confirmShellCheck?: (command: string) => Promise<boolean>;
  autoApprove?: (sessionId: string) => void;
  toolInvocationToken?: vscode.ChatParticipantToolToken;
  sessionResource?: vscode.Uri;
  trace?: TurnTrace;
  /** Test hook: an agent's definition (default: the configured agent files). */
  agentDef?: (name: string) => { agent: string; model?: string; readOnly: boolean; effort?: string; fallbacks?: string[] } | undefined;
}

export interface AcceptanceVerifyResult {
  ok: boolean;
  stopped: boolean;
  /** The spec path as given, `/` separated. */
  spec: string;
  /** The spec body's hash the results were judged against. */
  specHash?: string;
  results: AcceptanceResult[];
  met: number;
  total: number;
  check: AcceptanceCheckOutcome;
  /** True when the run's own check was reused instead of running one. */
  checkReused: boolean;
  verifier?: string;
  summary: string;
  error?: string;
}

const posix = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');

/** Markdown to the chat, when the stream has it (a stub or a closed stream never breaks the engine). */
function md(stream: vscode.ChatResponseStream, text: string): void {
  try { if (typeof (stream as Partial<vscode.ChatResponseStream>).markdown === 'function') { stream.markdown(text); } } catch { /* closed */ }
}

/**
 * Whether `rel` is a file inside `root`, links followed: `inside` when it resolves (realpath)
 * to a regular file under the real root; `outside` when it exists but resolves out of it.
 */
export function evidenceFileState(root: string, rel: string): 'inside' | 'outside' | 'missing' {
  let realRoot: string;
  try { realRoot = fs.realpathSync(root); } catch { return 'missing'; }
  let real: string;
  try { real = fs.realpathSync(nodePath.resolve(realRoot, rel)); } catch { return 'missing'; }
  const back = nodePath.relative(realRoot, real);
  if (!back || back === '..' || back.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(back)) { return 'outside'; }
  try { return fs.statSync(real).isFile() ? 'inside' : 'missing'; } catch { return 'missing'; }
}

/** Entries kept from one `submit_result` `acceptance` list. */
export const MAX_ACCEPTANCE_CLAIMS = 100;

/**
 * `submit_result`'s `acceptance` list as the ledger keeps it: entries that are objects with a
 * whole `item` number from 1, a boolean `met` and `evidence` absent or a list; others are
 * dropped. Evidence keeps strings only, trimmed, at most 200 characters, at most five; at most
 * 100 entries. Undefined when the argument is not a list. Paths are judged later (`checkAcceptance`).
 */
export function acceptanceClaimsFrom(raw: unknown): LedgerAcceptanceClaim[] | undefined {
  if (!Array.isArray(raw)) { return undefined; }
  const out: LedgerAcceptanceClaim[] = [];
  for (const e of raw) {
    if (out.length >= MAX_ACCEPTANCE_CLAIMS) { break; }
    if (!e || typeof e !== 'object' || Array.isArray(e)) { continue; }
    const { item, met, evidence } = e as Record<string, unknown>;
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1 || typeof met !== 'boolean') { continue; }
    if (evidence !== undefined && !Array.isArray(evidence)) { continue; }
    const paths = (evidence ?? []).filter((p): p is string => typeof p === 'string')
      .map(p => p.trim()).filter(p => p && p.length <= MAX_EVIDENCE_PATH_LENGTH).slice(0, MAX_EVIDENCE_PATHS);
    out.push({ item, met, evidence: paths });
  }
  return out;
}

/** The claims in an `acceptance` ledger item, as `checkAcceptance` reads them. */
function claimsOf(item: LedgerItem | undefined): AcceptanceClaim[] | undefined {
  if (item?.kind !== 'acceptance' || !Array.isArray(item.acceptance)) { return undefined; }
  return item.acceptance.map(a => ({ n: a.item, claim: a.met ? 'met' as const : 'not-met' as const, evidence: [...a.evidence] }));
}

/** The ledger's last check, when it is newer than its last diff (so it checked what is there now). */
function freshCheck(ledger: RunLedger | undefined): LedgerItem | undefined {
  const items = ledger?.items() ?? [];
  let check = -1;
  let diff = -1;
  items.forEach((i, at) => { if (i.kind === 'check') { check = at; } else if (i.kind === 'diff') { diff = at; } });
  return check > diff ? items[check] : undefined;
}

export async function runAcceptanceVerification(opts: AcceptanceVerifyOptions): Promise<AcceptanceVerifyResult> {
  const started = Date.now();
  const spec = posix(String(opts.specPath ?? ''));
  const verifierName = opts.verifier?.trim() || 'Reviewer';
  let check: AcceptanceCheckOutcome = 'none';
  let checkReused = false;
  let total = 0;
  let specHash: string | undefined;
  /** The one `verify.result` event, then the result: structure only (no item, prompt or reply text). */
  const end = (r: Omit<AcceptanceVerifyResult, 'spec' | 'specHash' | 'met' | 'total' | 'check' | 'checkReused' | 'verifier'> & { outcome: string }): AcceptanceVerifyResult => {
    const met = r.results.filter(x => x.status === 'met').length;
    const { outcome, ...rest } = r;
    traceEvent('verify.result', {
      ...traceFields(opts.trace), kind: 'verify', spec, met, total, check, checkReused, outcome, durationMs: Date.now() - started,
    });
    return { ...rest, spec, ...(specHash ? { specHash } : {}), met, total, check, checkReused, verifier: verifierName };
  };
  const stop = () => end({ ok: false, stopped: true, results: [], summary: 'Acceptance verification stopped: nothing recorded as met.', outcome: 'stopped' });
  const fail = (error: string, outcome: string) => {
    md(opts.stream, `\n\n**Acceptance verification:** ${error}\n\n`);
    return end({ ok: false, stopped: false, results: [], summary: `Acceptance verification failed: ${error}`, error, outcome });
  };

  const claimed: string[] = [];
  const created: string[] = [];
  try {
    if (opts.token.isCancellationRequested) { return stop(); }

    // 1. The spec, only from inside the project's .relay/ (no symbolic link on the way)
    const parsed = readSliceSpec(opts.wsRoot, spec);
    if (typeof parsed === 'string') { return fail(`the spec ${parsed}`, 'refused'); }
    specHash = parsed.bodyHash;
    const items = acceptanceItems(parsed);
    total = items.length;
    if (!total) { return end({ ok: true, stopped: false, results: [], summary: `${spec} has no acceptance items.`, outcome: 'no-items' }); }

    // The verifier is checked before anything runs: a writable agent never verifies
    const defOf = opts.agentDef ?? ((name: string) => getAgentConfigs()[name]?.definition);
    const def = defOf(verifierName);
    if (!def) { return fail(`there is no agent "${verifierName}" to verify with`, 'refused'); }
    if (def.readOnly !== true) { return fail(`${verifierName} is not a read-only agent, so it cannot verify; nothing was verified`, 'refused'); }

    // 2. The project check: the run's own when it checked the latest diff, else run once.
    //    The command comes only from resolveProjectCheck (the project's rules or manifests).
    const fresh = freshCheck(opts.ledger);
    if (fresh) {
      checkReused = true;
      check = fresh.passed === true ? 'passed' : fresh.passed === false ? 'failed' : 'refused';
    } else {
      const command = resolveProjectCheck(opts.wsRoot).command;
      if (command) {
        const allowed = opts.confirmShellCheck ? await opts.confirmShellCheck(command).catch(() => false) : true;
        if (opts.token.isCancellationRequested) { return stop(); }
        if (!allowed) {
          check = 'refused';
          opts.ledger?.append({ kind: 'check', author: 'ProjectCheck', round: 1, summary: `${command} (skipped by the user)`, body: 'The user did not allow the project check to run.' });
        } else {
          md(opts.stream, `\n\n_Checking before acceptance verification: \`${command}\`…_\n\n`);
          const ran = await runProjectCheck(command, opts.wsRoot, opts.token);
          if (opts.token.isCancellationRequested) { return stop(); }
          check = ran.ok ? 'passed' : 'failed';
          opts.ledger?.append({
            kind: 'check', author: 'ProjectCheck', round: 1, summary: `${command} (${ran.ok ? 'passed' : 'failed'})`,
            body: ran.output || (ran.ok ? 'Passed.' : 'Check failed with no output.'), passed: ran.ok,
          });
        }
      }
    }

    // 3. No passing check: nothing can be met, and no model turn is spent
    if (check !== 'passed') {
      const results = checkAcceptance({ items, claims: [], checkPassed: false, pathExists: () => false })
        .map(r => ({ ...r, status: 'unknown' as const, reason: 'check-not-passed' as const, evidence: [] }));
      const why = check === 'none' ? 'no project check was found' : check === 'refused' ? 'the project check was not allowed to run' : 'the project check failed';
      md(opts.stream, `\n\n_Acceptance not verified: ${why}._\n\n`);
      return end({ ok: true, stopped: false, results, summary: `Acceptance of ${spec}: 0 of ${total} met (${why}).`, outcome: 'check-not-passed' });
    }

    // 4. One verifier turn: read-only, its own session, on another model family than the builder's
    const planned = opts.quota ? opts.quota.plan(def, { diverseFrom: opts.builderRoute }) : undefined;
    const route: Route = planned?.route ?? { runner: def.agent, ...(def.model ? { model: def.model } : {}) };
    const target = route.runner !== def.agent ? variantName(verifierName, route.runner) : verifierName;
    const as = claimInstance(target, n => opts.sessionManager.isAgentBusy?.(n) ?? false);
    claimed.push(as);
    const sessionId = (await opts.sessionManager.createDetachedSession(as, opts.wsRoot)).sessionId;
    created.push(sessionId);
    // (held read-only whatever its agent file says later; a lock that fails stops here)
    const sm = opts.sessionManager as Partial<SessionManager>;
    try {
      if (typeof sm.markReadOnly !== 'function' || typeof sm.setCautiousMode !== 'function' || typeof sm.enforceReadOnly !== 'function' || sm.markReadOnly(sessionId) !== true) {
        throw new Error('no read-only lock');
      }
      await sm.setCautiousMode(sessionId).catch(() => undefined);
      await sm.enforceReadOnly(sessionId);
    } catch (e) {
      return fail(`the verifier's session could not be held read-only (${e instanceof Error ? e.message : String(e)}); nothing was verified`, 'refused');
    }
    if (route.model && typeof opts.sessionManager.setModel === 'function') { await opts.sessionManager.setModel(sessionId, route.model).catch(() => undefined); }
    if (opts.token.isCancellationRequested) { return stop(); }

    const changed = opts.changedFiles ?? [...new Set((opts.ledger?.items() ?? []).filter(i => i.kind === 'diff').flatMap(i => i.files ?? []))];
    const prompt = [
      `Verify the acceptance items of the slice spec \`${spec}\` against the code as it is now.`,
      'Judge each item from the code and the tests yourself, not from the builder\'s report or summary. This session is strictly read-only: do NOT edit files or run any shell command; read files with read tools only.',
      '', '## Acceptance items', '',
      ...parsed.acceptance.map((a, i) => `${i + 1}. ${a.text}`),
      '', '## Files this run changed', '',
      changed.length ? changed.map(f => `- ${f}`).join('\n') : '(none recorded)',
      '', `## Project check\n\nRelay ran the project check for this code and it passed${checkReused ? ' (the run\'s latest check)' : ''}.`,
      '', '## Your answer', '',
      'For every item, call `submit_result` once with `summary` and `acceptance`: a list of `{ item, met, evidence }` (item number, true or false,',
      'and up to five project-relative paths of the files that show it, tests included). OR end your reply with one line per item:',
      '`ACCEPTANCE <n>: MET (evidence: path/a, path/b)` or `ACCEPTANCE <n>: NOT MET` or `ACCEPTANCE <n>: UNKNOWN`.',
      'An item counts as met only with evidence paths that exist inside the project.',
    ].join('\n');

    opts.autoApprove?.(sessionId);
    // (a result an earlier turn of the session submitted is never this turn's)
    opts.takeSubmittedResult?.(sessionId);
    const ledgerBefore = opts.ledger?.items().length ?? 0;
    const blockId = hasSubagentParts() && typeof (opts.stream as { push?: unknown }).push === 'function' ? `verify-${crypto.randomUUID()}` : undefined;
    const modelName = formatSessionModelLabel(opts.sessionManager, sessionId, def, planned?.reason, route);
    const block: SubagentState = { agentName: verifierName, description: 'Verify acceptance', prompt: `Verify ${spec}`, modelName, done: false };
    if (blockId) { pushSubagent(opts.stream, blockId, block, false); } else { md(opts.stream, `\n\n#### ↳ ${verifierName} · Verify acceptance${modelName ? ` · ${modelName}` : ''}\n\n`); }
    const req = {
      prompt, command: undefined, references: [], toolReferences: [], toolInvocationToken: opts.toolInvocationToken,
      sessionResource: opts.sessionResource, model: undefined, id: crypto.randomUUID(),
    } as unknown as vscode.ChatRequest;
    log(`acceptance: verifying ${spec} with ${verifierName} (${as})`);
    const res = await opts.runTurn(sessionId, req, opts.stream, opts.token, { subagentId: blockId, trace: { ...opts.trace, kind: 'verify', spec } });
    const outcome: TurnOutcome = (res?.metadata as { outcome?: TurnOutcome } | undefined)?.outcome ?? { text: '', changedFiles: [] };
    if (blockId) { pushSubagent(opts.stream, blockId, { ...block, result: outcome.error ? `failed: ${outcome.error}` : outcome.text || '(no message)', done: true, isError: !!outcome.error }, true); }
    if (opts.token.isCancellationRequested) { return stop(); }
    if (outcome.error) { return fail(`${verifierName}: ${outcome.error}`, 'error'); }

    // 5. The answer: the verifier's `acceptance` item, else its reply text
    //    (the ledger is read only without `takeSubmittedResult`: another session of the same agent could write there)
    const submitted = opts.takeSubmittedResult
      ? opts.takeSubmittedResult(sessionId)
      : (opts.ledger?.items() ?? []).slice(ledgerBefore).filter(i => i.kind === 'acceptance' && i.author === verifierName).at(-1);
    const claims = claimsOf(submitted) ?? parseAcceptanceClaims(outcome.text ?? '');

    // 6. The cross-check: evidence must be files inside the working folder, links followed
    const outside = new Set<string>();
    const raw = checkAcceptance({
      items, claims, checkPassed: true,
      pathExists: p => {
        const state = evidenceFileState(opts.wsRoot, p);
        if (state === 'outside') { outside.add(p); }
        return state === 'inside';
      },
    });
    // (a well-formed path that leads out of the folder through a link is outside, not missing)
    const results = raw.map(r => (r.reason === 'evidence-missing' && r.evidence.some(p => outside.has(p)) ? { ...r, reason: 'evidence-outside' as const } : r));
    const met = results.filter(r => r.status === 'met').length;
    const lines = results.map(r => `- ${r.n}: ${r.status}${r.reason ? ` (${r.reason})` : ''}`).join('\n');
    md(opts.stream, `\n\n_Acceptance of \`${spec}\`: ${met} of ${total} met._\n\n${lines}\n\n`);
    return end({ ok: true, stopped: false, results, summary: `Acceptance of ${spec}: ${met} of ${total} met.\n${lines}`, outcome: 'verified' });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e), 'error');
  } finally {
    claimed.forEach(releaseInstance);
    for (const id of created) { void Promise.resolve(opts.sessionManager.closeSession?.(id)).catch(() => undefined); }
  }
}
