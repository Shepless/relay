import * as vscode from 'vscode';

import type { SessionManager } from '../core/SessionManager';
import type { AgentDefinition } from '../team/AgentDefinitions';
import type { HandoffRecord } from '../team/Handoffs';
import type { QuotaRouter } from '../team/QuotaRouter';
import { describeSkip, modelOrder, RATE_LIMIT } from '../team/ModelRouting';
import type { TurnOutcome } from './RelayChatParticipant';
import { logError } from '../utils/Logger';

/** What a chat turn needs from the team (set once the hand-off hub and usage tracking exist). */
export interface TeamServices {
  quota: QuotaRouter;
  recordsFor(stream: object): HandoffRecord[];
}

/**
 * Run the chat agent's turn on the right model: its file's model, else the first
 * fallback whose usage limit is not used up; a turn that still fails on a usage
 * limit is retried on the next fallback. `ownModel`: false when the user picked
 * another model in the picker (that choice is kept as it is).
 */
export async function runOnBestModel(opts: {
  agentName: string;
  def: AgentDefinition | undefined;
  sessionId: string;
  ownModel: boolean;
  team: TeamServices | undefined;
  sessionManager: SessionManager;
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  run: () => Promise<vscode.ChatResult>;
}): Promise<vscode.ChatResult> {
  const { agentName, def, sessionId, stream, token, sessionManager } = opts;
  if (!def || !opts.ownModel) { return opts.run(); }
  const order = modelOrder(def);
  const choice = opts.team ? opts.team.quota.choose(def) : { model: order[0], skipped: [] };
  const start = Math.max(0, order.indexOf(choice.model));
  const models = order.slice(start);
  const setModel = (m: string) => sessionManager.setModel(sessionId, m).catch(e => logError(`${agentName}: model ${m} not set`, e));
  if (start > 0 && choice.model) {
    await setModel(choice.model);
    stream.markdown(`${describeSkip(agentName, choice.skipped, choice.model)}\n\n`);
  }
  let result: vscode.ChatResult = {};
  for (let i = 0; i < models.length; i++) {
    if (i > 0) {
      stream.markdown(`\n\n_${agentName} hit a usage limit; retrying on **${models[i]}**._\n\n`);
      await setModel(models[i]!);
    }
    result = await opts.run();
    const outcome = (result.metadata as { outcome?: TurnOutcome } | undefined)?.outcome;
    if (!outcome?.error || !RATE_LIMIT.test(outcome.error) || token.isCancellationRequested) { break; }
  }
  return result;
}

/** The end-of-turn card for a turn with hand-offs: who did what, which files, each verdict. */
export function summaryCard(records: HandoffRecord[]): string {
  const files = [...new Set(records.flatMap(r => r.files))];
  const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
  const gist = (r: HandoffRecord) => {
    const first = r.report.split(/\n\s*\n|(?<=[.!?])\s/)[0] ?? '';
    return cell(first.length > 140 ? `${first.slice(0, 137)}…` : first) || '—';
  };
  const rows = records.map(r => `| ${r.ok ? '✓' : '✗'} ${cell(r.agent)}${r.round > 1 ? ` (round ${r.round})` : ''} | ${r.ok ? gist(r) : cell(r.status)} | ${r.files.length ? r.files.map(f => `\`${cell(f)}\``).join(', ') : '—'} |`);
  return [
    '\n\n---\n\n**Team summary**', '',
    '| Agent | Result | Files |', '|---|---|---|', ...rows, '',
    files.length ? `${files.length} file${files.length === 1 ? '' : 's'} changed in all.` : 'No files changed.',
    '',
  ].join('\n');
}

/**
 * One-click next steps after a turn with hand-offs: send work back to an agent that
 * changed files, ask a reviewer (a read-only agent) or a failed agent again.
 */
export function followupsFor(records: HandoffRecord[]): vscode.ChatFollowup[] {
  const latest = new Map<string, HandoffRecord>();
  for (const r of records) { latest.set(r.agent, r); }
  const out: vscode.ChatFollowup[] = [];
  for (const r of [...latest.values()].reverse()) {
    if (r.files.length && !r.readOnly) {
      out.push({ label: `Send back to ${r.agent}`, prompt: `Hand this back to ${r.agent}: address the points raised above, then report back.` });
    } else {
      out.push({ label: `Ask ${r.agent} again`, prompt: `Ask ${r.agent} to look again${r.ok ? ' at the latest changes' : ' (it did not finish last time)'} and report back.` });
    }
  }
  return out.slice(0, 3);
}
