import type * as vscode from 'vscode';
import type { SessionNotification } from '@agentclientprotocol/sdk';

import type { SessionManager } from '../core/SessionManager';
import type { SessionUpdateHandler } from '../handlers/SessionUpdateHandler';

/**
 * Making a hand-off end with the answer it was asked for, not a progress note: the closing
 * rule every task gets, the check of its reply, and the nudge (in the same session, which
 * still has all its work) when the reply was only a progress note.
 */

/** Added to every hand-off task. */
export const HANDOFF_CONTRACT = [
  'Your task follows. How to end it: reply with your complete final answer to this task. Never end with a progress note or a promise of later work',
  '("waiting for...", "I will report..."): anything you start (subagents, background jobs, cross-checks) must finish before you reply.',
  'End with a short summary of what was asked against what you actually did (files changed, branch, commit or PR, checks run with their results),',
  'and anything unverified or still open. If you cannot finish, say what is done and what is not, and why.',
].join(' ');

/** What the same session is asked when its reply was a progress note. */
export const FINAL_NUDGE = [
  'Your last reply was a progress note, not the answer. Do not start new work and do not redo what you have done:',
  'send your complete final answer now, from what you already have (including any results that came in since).',
  'Say concisely what was asked against what was done (files, branch, commit or PR, checks run), and mark anything unverified or unfinished.',
].join(' ');

/** What the same session is asked when its turn ended on tool steps with nothing visible after them. */
export const MISSING_SUMMARY_NUDGE = 'Your turn ended after tool steps with no visible summary below them (text written before the last tool step is collapsed by the chat). '
  + 'Do not run more tools or redo any work: write a concise final summary now covering what was asked vs what was done (files, commits/PR, checks run) and anything still open.';

const PROGRESS = new RegExp(/\b(waiting( briefly)? (for|on|until)|will (now )?(report|send|compile|follow up|get back|update|share|continue)|still (running|working|in progress)|in progress|once (the|they|it|those|these)\b[^.]{0,60}\b(finish|finishes|complete|completes|done|return)|stand(ing)? by|check back|let me wait|i('| a)m (now )?(waiting|working on)|running in the background|in the background)\b/.source, 'gi');
/** Words that turn a progress phrase into its opposite ("nothing is still running"). */
const NEGATED = /\b(not|no longer|nothing( is| was)?|never|isn't|aren't|wasn't|no)\s*$/i;

/** A progress phrase in the text that is not negated. */
function saysProgress(text: string): boolean {
  for (const m of text.matchAll(PROGRESS)) {
    if (!NEGATED.test(text.slice(Math.max(0, (m.index ?? 0) - 20), m.index))) { return true; }
  }
  return false;
}

/**
 * Whether a hand-off's reply is a progress note rather than an answer: empty, or short and
 * saying it is still waiting or will report later. A long reply is taken as an answer even if
 * it mentions waiting somewhere.
 */
export function looksLikeProgress(text: string): boolean {
  const t = text.trim();
  if (!t) { return true; }
  if (t.length > 1500) { return false; }
  const tail = t.slice(-500);
  // (a trailing "…" only on a short, one-paragraph reply: an answer may end a list that way)
  return saysProgress(tail) || (t.length < 300 && !t.includes('\n\n') && /(\.\.\.|…)\s*$/.test(t));
}

/** Why a turn's end shows no usable summary: a progress note, or nothing below its tool steps. */
export type SummaryGap = 'progress' | 'folded';

/**
 * Whether a finished turn left the chat without a summary the user can see: `progress` when
 * its reply (or the text before its last tool step, with nothing after) was a progress note,
 * `folded` when it ran steps and wrote nothing after the last one (VS Code folds the earlier
 * text into "Completed N steps"). Undefined for a failed or stopped turn, or one with an answer.
 */
export function summaryGapReason(
  outcome: { text: string; afterToolsText?: string; toolCount?: number; error?: string; stopReason?: string } | undefined,
  hadDelegatedWork = false,
): SummaryGap | undefined {
  if (!outcome || outcome.error || (outcome.stopReason && outcome.stopReason !== 'end_turn')) { return undefined; }
  const visible = outcome.afterToolsText !== undefined ? outcome.afterToolsText.trim() : outcome.text.trim();
  const ranSteps = (outcome.toolCount ?? 0) > 0 || hadDelegatedWork;
  if (ranSteps && !visible) {
    const earlier = outcome.text.trim();
    return earlier !== '' && looksLikeProgress(earlier) ? 'progress' : 'folded';
  }
  if (looksLikeProgress(visible)) { return 'progress'; }
  return undefined;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Wait for work the agent left running after its turn (its own subagents finishing, which
 * arrive as late updates on its session) to settle: until the session has been quiet for
 * `quietMs` and is not busy, at most `maxMs`. Their results then reach the session before it
 * is asked for its answer.
 */
export async function waitForQuiet(opts: {
  sessionId: string; sessionManager: SessionManager; updates?: SessionUpdateHandler; token: vscode.CancellationToken;
  quietMs?: number; maxMs?: number; minMs?: number;
}): Promise<{ lateUpdates: number }> {
  const { sessionId, sessionManager, updates, token } = opts;
  const quietMs = opts.quietMs ?? 15_000;
  const maxMs = opts.maxMs ?? 10 * 60_000;
  let last = Date.now();
  let lateUpdates = 0;
  const listener = (n: SessionNotification) => { if (n.sessionId === sessionId) { last = Date.now(); lateUpdates++; } };
  updates?.addListener(listener);
  const started = Date.now();
  try {
    await sleep(opts.minMs ?? 3000);
    while (!token.isCancellationRequested && Date.now() - started < maxMs
      && (sessionManager.isBusy(sessionId) || (lateUpdates > 0 && Date.now() - last < quietMs))) {
      await sleep(1000);
    }
  } finally {
    updates?.removeListener(listener);
  }
  return { lateUpdates };
}
