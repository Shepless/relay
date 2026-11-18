import * as vscode from 'vscode';
import { actionRow } from '../chat/ActionRow';
import * as crypto from 'node:crypto';
import * as path from 'node:path';

import type { SessionManager } from '../core/SessionManager';
import type { ChatTurnRunner, TurnOutcome } from '../chat/RelayChatParticipant';
import type { Stage, Workflow } from './WorkflowDefinitions';
import type { WorkflowProgress } from '../team/WorkTree';
import type { Thoroughness } from '../team/ModelRouting';
import type { QuotaRouter } from '../team/QuotaRouter';
import { claimInstance, getAgentConfigs, releaseInstance } from '../config/AgentConfig';
import { log, logError } from '../utils/Logger';
import { runProjectCheck } from './ProjectCheck';
import { runReviewLoop } from './ReviewLoop';
import { runSpecSignoff } from './SpecSignoff';
import { RunSessionRegistry, type LedgerItem, type RunLedger } from './RunLedger';
import { textStats, traceEvent, traceFields, type TurnTrace } from '../trace/Trace';
import { FINAL_NUDGE, MISSING_SUMMARY_NUDGE, summaryGapReason, waitForQuiet } from '../team/FinalReport';

/** A decision on a gate card: go on, send the work back (with a note), or stop the workflow. */
export type GateDecision = { action: 'approve' } | { action: 'back'; note: string } | { action: 'stop' };

/** Gate cards waiting for the user, answered by `relay.workflow.gate` (their buttons). */
export class GateCards {
  private readonly waiting = new Map<string, (d: GateDecision) => void>();

  /** Show a card with Approve / Send back… / Stop and wait for the user (Stop when the turn is cancelled). */
  ask(stream: vscode.ChatResponseStream, token: vscode.CancellationToken, text: string, approveLabel = 'Approve'): Promise<GateDecision> {
    const id = crypto.randomUUID().slice(0, 8);
    stream.markdown(`\n\n${text}\n\n`);
    actionRow(stream, [
      { title: approveLabel, command: 'relay.workflow.gate', arguments: [id, 'approve'] },
      { title: 'Send back…', command: 'relay.workflow.gate', arguments: [id, 'back'] },
      { title: 'Stop', command: 'relay.workflow.gate', arguments: [id, 'stop'] },
    ]);
    return new Promise(resolve => {
      const sub = token.onCancellationRequested(() => { this.waiting.delete(id); sub.dispose(); resolve({ action: 'stop' }); });
      this.waiting.set(id, d => { sub.dispose(); resolve(d); });
    });
  }

  /** Cards waiting for an answer (their ids, oldest first). */
  pending(): string[] {
    return [...this.waiting.keys()];
  }

  /** A card's button. Send back asks for the note first. */
  async answer(id: string, action: 'approve' | 'back' | 'stop'): Promise<void> {
    const resolve = this.waiting.get(id);
    if (!resolve) { void vscode.window.showInformationMessage('Relay: that step of the workflow was already decided.'); return; }
    if (action === 'back') {
      const note = await vscode.window.showInputBox({ title: 'Send back', prompt: 'What should change? (the stage it goes back to gets this note)' });
      if (note === undefined) { return; } // (Escape: the card keeps waiting)
      this.waiting.delete(id);
      resolve({ action: 'back', note });
      return;
    }
    this.waiting.delete(id);
    resolve({ action });
  }
}

export interface WorkflowDeps {
  sessionManager: SessionManager;
  runTurn: ChatTurnRunner;
  gates: GateCards;
  /** The chat's agent and session: stages it runs use the chat's own session. */
  chatAgent: string;
  chatSessionId: string;
  stream: vscode.ChatResponseStream;
  token: vscode.CancellationToken;
  cwd?: string;
  /** Auto-approve the stages' permission requests (the chat's choice). */
  autoApprove(sessionId: string): void;
  /** Knowledge the user pinned (#area): every stage gets it, and hand-offs from a stage too. */
  pinned?: string;
  pin?(sessionId: string, brief: string | undefined): void;
  /** Shared run clipboard and session phonebook when running across stages and loops. */
  ledger?: RunLedger;
  registry?: RunSessionRegistry;
  quota?: QuotaRouter;
  thoroughness?: Thoroughness;
  takeSubmittedResult?: (sessionId: string) => LedgerItem | undefined;
  /** The Work view: the workflow's stages and the sessions of other agents' stages. */
  work?: {
    progress(rootSession: string, progress: WorkflowProgress | undefined): void;
    link(rootSession: string, sessionId: string, agent: string, task: string, round: number): void;
  };
  /** The chat turn's place in the work (its chat and run): each stage's turn adds the workflow, stage and round. */
  trace?: TurnTrace;
  /** The user's steering notes for this run (`<steering-note>` block, '' when none): taken between stages and loop rounds only. */
  steer?: () => string;
}

interface StageOutput { stage: string; agent: string; round: number; text: string }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** A stage's result as later stages get it: a design or review must reach the next stage whole (about 10k tokens each). */
export const STAGE_RESULT_MAX = 40_000;

/** Longer than `max`: the beginning and the end, with how much was cut said in the text. */
export function clipMiddle(s: string, max: number): string {
  if (s.length <= max) { return s; }
  const head = Math.ceil(max / 2);
  // (never half a surrogate pair at either cut)
  let a = head;
  let b = s.length - (max - head);
  if (/[\uD800-\uDBFF]/.test(s[a - 1] ?? '')) { a--; }
  if (/[\uDC00-\uDFFF]/.test(s[b] ?? '')) { b++; }
  return `${s.slice(0, a)}\n\n[... ${(b - a).toLocaleString('en-US')} of ${s.length.toLocaleString('en-US')} characters cut here ...]\n\n${s.slice(b)}`;
}

/**
 * Why a stage's turn did not finish, or undefined when it did: the runner ended it other than
 * `end_turn` (cancelled by the runner, refusal, max_tokens, ...) without the user stopping it
 * and without an error (an error fails the stage on its own).
 */
export function unfinishedReason(outcome: TurnOutcome | undefined, userCancelled: boolean): string | undefined {
  if (userCancelled || !outcome || outcome.error || !outcome.stopReason || outcome.stopReason === 'end_turn') { return undefined; }
  return outcome.stopReason;
}

/** What a stage's agent is sent: the request, the earlier stages' results, any note it was sent back with, and its job. */
export function stagePrompt(wf: Workflow, stage: Stage, round: number, request: string, outputs: StageOutput[], feedback?: string): string {
  // The latest result of each earlier stage
  const latest = new Map<string, StageOutput>();
  for (const o of outputs) { latest.set(o.stage, o); }
  const earlier = [...latest.values()].filter(o => o.stage !== stage.name || feedback);
  return [
    `You are doing the "${stage.name}" stage of the "${wf.name}" workflow${round > 1 ? ` (round ${round})` : ''}.`,
    '', `The request:\n${request || '(none given)'}`,
    ...(earlier.length ? ['', 'Results of the stages so far:', ...earlier.map(o => `\n### ${o.stage} (${o.agent}${o.round > 1 ? `, round ${o.round}` : ''})\n${clipMiddle(o.text, STAGE_RESULT_MAX)}`)] : []),
    ...(feedback ? ['', `This stage was sent back. What must change:\n${clip(feedback, 6000)}`] : []),
    '', `Your job in this stage:\n${stage.instructions || stage.name}`,
    ...(stage.gate.kind === 'verdict' ? ['', 'End your reply with one line: "VERDICT: APPROVED" when it is ready, or "VERDICT: CHANGES NEEDED" followed by exactly what must change.'] : []),
  ].join('\n');
}

/**
 * Run a workflow in a chat turn: each stage by its agent (the chat's own agent in the chat's
 * session, others in sessions of their own for the run, kept across rounds), its gate
 * deciding what comes next. A failed gate sends the work back (`on-fail`); after
 * `max-rounds` failures you are asked. Paid stages always ask before they start.
 */
export async function runWorkflow(wf: Workflow, request: string, deps: WorkflowDeps): Promise<vscode.ChatResult> {
  const { stream, token, sessionManager } = deps;
  const configs = getAgentConfigs();
  const missing = [...new Set(wf.stages.map(s => s.agent))].filter(a => !configs[a]);
  if (missing.length) {
    stream.markdown(`**The ${wf.name} workflow needs agents you do not have:** ${missing.join(', ')}. Create them, or change the workflow (${vscode.workspace.asRelativePath(wf.file)}).`);
    return {};
  }
  stream.markdown(`**${wf.name} workflow**: ${wf.stages.map(s => s.name).join(' → ')}\n\n`);
  const run = crypto.randomUUID();
  const started = Date.now();
  // (stages on other agents, and their loops, work under the chat's session: one parent link)
  const baseTrace: TurnTrace = { ...deps.trace, kind: 'workflow', wf: run, parentSession: deps.chatSessionId };
  traceEvent('wf.start', {
    ...traceFields(baseTrace), name: wf.name, sessionId: deps.chatSessionId,
    stages: wf.stages.map(s => ({ stage: s.name, agent: s.agent, gate: s.gate.kind, loop: s.loop ?? null })),
  });
  const registry = deps.registry ?? new RunSessionRegistry();
  const runId = deps.ledger?.runId ?? run;
  /** Files any stage changed (its turns and review loops): the run's outcome reports them all. */
  const changed = new Set<string>();
  registry.bind(runId, deps.chatAgent, deps.chatSessionId);
  const sessions = new Map<string, string>([[deps.chatAgent, deps.chatSessionId]]);
  const createdSessions: string[] = [];
  const claimed: string[] = [];
  const sessionFor = async (agent: string): Promise<string> => {
    const known = sessions.get(agent);
    if (known) { return known; }
    const registered = registry.get(runId, agent);
    if (registered && (typeof sessionManager.getSession !== 'function' || !!sessionManager.getSession(registered))) {
      sessions.set(agent, registered);
      return registered;
    }
    const as = claimInstance(agent, n => sessionManager.isAgentBusy(n));
    claimed.push(as);
    const id = (await sessionManager.createDetachedSession(as, deps.cwd)).sessionId;
    createdSessions.push(id);
    sessions.set(agent, id);
    registry.bind(runId, agent, id);
    return id;
  };
  const outputs: StageOutput[] = [];
  const rounds = new Map<string, number>();
  // The Work view's stage bar
  const statuses = new Map<string, WorkflowProgress['stages'][number]['status']>(wf.stages.map(s => [s.name, 'todo']));
  const show = (name?: string, status?: WorkflowProgress['stages'][number]['status']) => {
    if (name && status) { statuses.set(name, status); }
    deps.work?.progress(deps.chatSessionId, { name: wf.name, run, stages: wf.stages.map(s => ({ name: s.name, agent: s.agent, status: statuses.get(s.name)!, rounds: rounds.get(s.name) ?? 0 })) });
  };
  show();
  const failures = new Map<string, number>();
  const done: string[] = [];
  const index = (name: string) => wf.stages.findIndex(s => s.name.toLowerCase() === name.toLowerCase());
  let feedback: string | undefined;
  let i = 0;
  let status = 'done';
  try {
    while (i < wf.stages.length) {
      if (token.isCancellationRequested) { status = 'stopped'; break; }
      const stage = wf.stages[i];
      // A paid or confirmed stage (a deploy) starts only on your yes, every time
      if (stage.gate.kind === 'paid' || stage.gate.kind === 'confirm') {
        show(stage.name, 'waiting');
        const d = await deps.gates.ask(stream, token, stage.gate.kind === 'paid'
          ? `**${stage.name} starts paid work** (it costs money: ${stage.agent} runs it). Start it only if you mean to.`
          : `**Start ${stage.name}?** ${stage.agent} runs it next${stage.instructions ? `: ${clip(stage.instructions.split('\n')[0], 160)}` : '.'}`,
          stage.gate.kind === 'paid' ? 'Start paid stage' : `Start ${stage.name}`);
        if (d.action === 'stop') { status = 'stopped'; break; }
        if (d.action === 'back') { feedback = d.note; i = index(stage.onFail ?? wf.stages[Math.max(0, i - 1)].name); continue; }
      }
      const round = (rounds.get(stage.name) ?? 0) + 1;
      rounds.set(stage.name, round);
      stream.markdown(`\n\n### ${i + 1}. ${stage.name} · ${stage.agent}${stage.loop === 'review' ? ` ⇄ ${stage.critic ?? 'Reviewer'}` : ''}${round > 1 ? ` · round ${round}` : ''}\n\n`);
      // (running before its agent starts: the Work view keeps the chat while it spawns)
      show(stage.name, 'running');

      const stageTrace: TurnTrace = { ...baseTrace, stage: stage.name, round };
      if (stage.loop === 'signoff') {
        traceEvent('wf.stage.start', { ...traceFields(stageTrace), agent: stage.agent, loop: 'signoff' });
        if (!deps.cwd) { show(stage.name, 'failed'); stream.markdown(`\n\n**${stage.name} failed:** no project folder is open to write the spec in.`); status = `failed at ${stage.name}`; break; }
        const signoffRequest = [request, stage.instructions, feedback ? `This stage was sent back. What must change:\n${clip(feedback, 6000)}` : ''].filter(Boolean).join('\n\n');
        feedback = undefined;
        const signed = await runSpecSignoff({
          request: signoffRequest,
          wsRoot: deps.cwd,
          // (a spec path in the request is the one refined; otherwise the author names its files)
          specPath: /(?:^|[\s`(])(\.relay\/[^\s`)]+\.md)\b/.exec(request)?.[1],
          author: stage.agent,
          critics: [stage.critic ?? 'Reviewer'],
          sessionManager,
          runTurn: deps.runTurn,
          stream,
          token,
          ledger: deps.ledger,
          quota: deps.quota,
          takeSubmittedResult: deps.takeSubmittedResult,
          confirm: async text => (await deps.gates.ask(stream, token, text, 'Approve spec')).action === 'approve',
          autoApprove: deps.autoApprove,
          pinned: deps.pinned,
          trace: stageTrace,
          steer: deps.steer,
        });
        const signedStats = textStats(signed.summary);
        traceEvent('wf.stage.end', { ...traceFields(stageTrace), loop: 'signoff', approved: signed.approved, error: !!signed.error, resultChars: signedStats.chars, resultHash: signedStats.hash });
        if (token.isCancellationRequested) { status = `stopped at ${stage.name}`; break; }
        if (signed.error) { show(stage.name, 'failed'); status = `failed at ${stage.name}`; break; }
        outputs.push({ stage: stage.name, agent: stage.agent, round, text: signed.summary });
        if (!signed.approved) { status = `stopped at ${stage.name}`; break; }
        signed.files.forEach(f => changed.add(path.join(deps.cwd!, f)));
        done.push(stage.name);
        show(stage.name, 'done');
        i++;
        continue;
      }
      if (stage.loop === 'review') {
        traceEvent('wf.stage.start', { ...traceFields(stageTrace), agent: stage.agent, loop: 'review' });
        const loopTask = deps.ledger
          ? `${request ? `Request:\n${request}\n\n` : ''}Stage "${stage.name}" instructions:\n${stage.instructions || stage.name}`
          : stagePrompt(wf, stage, round, request, outputs, feedback);
        feedback = undefined;
        const loopRes = await runReviewLoop({
          task: loopTask,
          generator: stage.agent,
          critic: stage.critic ?? 'Reviewer',
          maxRounds: stage.maxRounds,
          checkCommand: stage.check ?? (stage.gate.kind === 'check' ? stage.gate.command : 'auto'),
          thoroughness: deps.thoroughness ?? 'balanced',
          cwd: deps.cwd,
          stageName: stage.name,
          sessionManager,
          runTurn: deps.runTurn,
          stream,
          token,
          ledger: deps.ledger,
          registry,
          quota: deps.quota,
          gates: deps.gates,
          takeSubmittedResult: deps.takeSubmittedResult,
          autoApprove: deps.autoApprove,
          pinned: deps.pinned,
          pin: deps.pin,
          onProgress: p => {
            rounds.set(stage.name, Math.max(1, p.round));
            show(stage.name, p.phase === 'gate' ? 'waiting' : 'running');
          },
          onSessionLinked: (sid, ag, t, r) => {
            if (sid !== deps.chatSessionId) { deps.work?.link(deps.chatSessionId, sid, ag, `${stage.name}: ${t}`, r); }
          },
          trace: stageTrace,
          steer: deps.steer,
        });
        const loopResult = textStats(loopRes.summary || loopRes.lastGeneratorText);
        traceEvent('wf.stage.end', {
          ...traceFields(stageTrace), loop: 'review', approved: loopRes.approved, stopped: loopRes.stopped, error: !!loopRes.error,
          rounds: loopRes.roundsUsed, resultChars: loopResult.chars, resultHash: loopResult.hash, empty: loopResult.chars === 0,
        });
        rounds.set(stage.name, Math.max(1, loopRes.roundsUsed));
        loopRes.changedFiles.forEach(f => changed.add(deps.cwd && !path.isAbsolute(f) ? path.join(deps.cwd, f) : f));
        if (token.isCancellationRequested || loopRes.stopped) { status = `stopped at ${stage.name}`; break; }
        if (loopRes.error) { show(stage.name, 'failed'); stream.markdown(`\n\n**${stage.name} failed:** ${loopRes.error}`); status = `failed at ${stage.name}`; break; }
        outputs.push({ stage: stage.name, agent: stage.agent, round: loopRes.roundsUsed, text: loopRes.summary || loopRes.lastGeneratorText });
        if (!loopRes.approved) {
          if (stage.onFail && stage.onFail.toLowerCase() !== stage.name.toLowerCase()) {
            show(stage.name, 'todo');
            feedback = loopRes.summary;
            i = index(stage.onFail);
            continue;
          }
          status = `stopped at ${stage.name}`;
          break;
        }
        if (stage.gate.kind === 'you') {
          show(stage.name, 'waiting');
          const d = await deps.gates.ask(stream, token, `**${stage.name} is done.** Approve to go on to ${wf.stages[i + 1]?.name ?? 'the end'}, or send it back with a note.`);
          if (d.action === 'stop') { status = 'stopped'; break; }
          if (d.action === 'back') { show(stage.name, 'todo'); feedback = d.note; i = index(stage.onFail ?? stage.name); continue; }
        }
        done.push(stage.name);
        show(stage.name, 'done');
        i++;
        continue;
      }

      const reused = sessions.has(stage.agent) || !!registry.get(runId, stage.agent);
      const sessionId = await sessionFor(stage.agent);
      deps.autoApprove(sessionId);
      if (sessionId !== deps.chatSessionId) { deps.work?.link(deps.chatSessionId, sessionId, stage.agent, `${stage.name}: ${stage.instructions || request}`, round); }
      // (between stages: a steering note the user sent meanwhile goes to the next stage's agent)
      const prompt = `${deps.pinned ?? ''}${deps.steer?.() ?? ''}${stagePrompt(wf, stage, round, request, outputs, feedback)}`;
      if (deps.pinned) { deps.pin?.(sessionId, deps.pinned); }
      feedback = undefined;
      log(`workflow ${wf.command}: ${stage.name} (round ${round}) on ${stage.agent}`);
      const req = { prompt, command: undefined, references: [], toolReferences: [], toolInvocationToken: undefined, model: undefined, id: crypto.randomUUID() } as unknown as vscode.ChatRequest;
      // (a result submitted in an earlier turn of a reused session is stale: never this stage's)
      deps.takeSubmittedResult?.(sessionId);
      const sentStats = textStats(prompt);
      traceEvent('wf.stage.start', { ...traceFields(stageTrace), agent: stage.agent, sessionId, sessionReused: reused, promptChars: sentStats.chars });
      const result = await deps.runTurn(sessionId, req, stream, token, { trace: stageTrace });
      let outcome = (result.metadata as { outcome?: TurnOutcome } | undefined)?.outcome;
      // The stage ended without a result the chat shows (a progress note, or nothing after its
      // last tool step, folded into "Completed N steps"): its session is asked once for it,
      // before its output is kept and its gate judged
      const gap = !token.isCancellationRequested ? summaryGapReason(outcome) : undefined;
      if (gap && outcome) {
        if (gap === 'progress' || sessionManager.isBusy(sessionId)) {
          await waitForQuiet({ sessionId, sessionManager, token, minMs: gap === 'progress' ? 2500 : 0, quietMs: 2000 });
        }
        if (!token.isCancellationRequested) {
          log(`workflow ${wf.command}: ${stage.name} on ${stage.agent} ended with ${gap === 'progress' ? 'a progress note' : 'no visible summary after tools'}; asking for its result`);
          deps.autoApprove(sessionId);
          // (a verdict stage is reminded of its verdict line: the gate reads it from this reply)
          const verdictAsk = stage.gate.kind === 'verdict'
            ? ' End your reply with one line: "VERDICT: APPROVED" when it is ready, or "VERDICT: CHANGES NEEDED" followed by what must change.' : '';
          const nudge = { ...req, prompt: `${gap === 'progress' ? FINAL_NUDGE : MISSING_SUMMARY_NUDGE}${verdictAsk}`, id: crypto.randomUUID() } as unknown as vscode.ChatRequest;
          const again = (await deps.runTurn(sessionId, nudge, stream, token, { trace: { ...stageTrace, kind: 'nudge' } })).metadata as { outcome?: TurnOutcome } | undefined;
          if (again?.outcome) {
            // (the earlier text is kept before the reply: a verdict written before the last tool
            // step still counts when the reply omits one, and a verdict in the reply wins)
            const before = outcome.text.trim();
            outcome = {
              ...again.outcome,
              text: before ? `${before}\n\n${again.outcome.text}` : again.outcome.text,
              changedFiles: [...new Set([...outcome.changedFiles, ...again.outcome.changedFiles])],
            };
          }
        }
      }
      const stageResult = textStats(outcome?.text);
      // (empty: the stage gave no usable result, the turn cut off or silent)
      traceEvent('wf.stage.end', {
        ...traceFields(stageTrace), sessionId, stopReason: outcome?.stopReason ?? null, error: !!outcome?.error,
        resultChars: stageResult.chars, resultHash: stageResult.hash,
        empty: outcome?.stopReason !== 'end_turn' || !outcome?.text.trim(),
      });
      outcome?.changedFiles.forEach(f => changed.add(f));
      if (token.isCancellationRequested) { status = 'stopped'; break; }
      if (outcome?.error) { show(stage.name, 'failed'); stream.markdown(`\n\n**${stage.name} failed:** ${outcome.error}`); status = `failed at ${stage.name}`; break; }
      const text = outcome?.text ?? '';
      const unfinished = unfinishedReason(outcome, token.isCancellationRequested);
      if (unfinished) {
        log(`workflow ${wf.command}: ${stage.name} (round ${round}) on ${stage.agent} did not finish: stopReason=${unfinished}`);
        show(stage.name, 'waiting');
        const d = await deps.gates.ask(stream, token, `**${stage.name} did not finish** (${stage.agent}'s turn ended as "${unfinished}" before it gave a result). Send it back to run again, go on anyway, or stop.`, 'Go on anyway');
        if (d.action === 'stop') { status = `stopped at ${stage.name}`; break; }
        if (d.action === 'back') {
          show(stage.name, 'todo');
          feedback = d.note.trim() || 'Your last turn on this stage was cut off before it finished. Give your complete result as your reply.';
          continue;
        }
      }
      outputs.push({ stage: stage.name, agent: stage.agent, round, text });
      if (deps.ledger) {
        const submitted = deps.takeSubmittedResult?.(sessionId);
        if (!submitted || !deps.ledger.getItem(submitted.id)) {
          deps.ledger.recordOutcomeFallback({ author: stage.agent, stage: stage.name, round, text });
        }
      }
      // Gone on from an unfinished stage: its reply holds no verdict and you already decided
      // (a check gate still runs: it does not depend on the reply)
      if (unfinished && stage.gate.kind !== 'check') { done.push(stage.name); show(stage.name, 'done'); i++; continue; }

      // The gate
      let passed = true;
      let why = '';
      if (stage.gate.kind === 'verdict') {
        // (the last verdict counts: "VERDICT: CHANGES NEEDED … then it would be VERDICT: APPROVED" is not approved)
        passed = /approved/i.test([...text.matchAll(/VERDICT:\s*(APPROVED|CHANGES NEEDED)/gi)].at(-1)?.[1] ?? '');
        why = text;
        stream.markdown(`\n\n_${stage.name}: ${passed ? 'approved' : 'changes needed'}._\n\n`);
      } else if (stage.gate.kind === 'check') {
        stream.markdown(`\n\n_Checking: \`${stage.gate.command}\`…_\n\n`);
        const check = await runProjectCheck(stage.gate.command, deps.cwd, token);
        passed = check.ok;
        why = `\`${stage.gate.command}\` failed:\n\n${check.output}`;
        stream.markdown(`${passed ? '_Check passed._' : `_Check failed:_\n\n\`\`\`\n${check.output}\n\`\`\``}\n\n`);
      } else if (stage.gate.kind === 'you') {
        show(stage.name, 'waiting');
        const d = await deps.gates.ask(stream, token, `**${stage.name} is done.** Approve to go on to ${wf.stages[i + 1]?.name ?? 'the end'}, or send it back with a note.`);
        if (d.action === 'stop') { status = 'stopped'; break; }
        if (d.action === 'back') { show(stage.name, 'todo'); feedback = d.note; i = index(stage.onFail ?? stage.name); continue; }
      }
      if (passed) { done.push(stage.name); show(stage.name, 'done'); i++; continue; }

      // A failed gate: back to on-fail, until max-rounds; then you are asked
      const fails = (failures.get(stage.name) ?? 0) + 1;
      failures.set(stage.name, fails);
      if (fails >= stage.maxRounds) {
        show(stage.name, 'waiting');
        const d = await deps.gates.ask(stream, token, `**Stuck at ${stage.name}** after ${fails} round${fails === 1 ? '' : 's'}. Approve it anyway, send it back with a note, or stop.`, 'Approve anyway');
        if (d.action === 'stop') { status = `stopped at ${stage.name}`; break; }
        if (d.action === 'approve') { done.push(stage.name); show(stage.name, 'done'); i++; continue; }
        failures.set(stage.name, 0);
        feedback = `${d.note}\n\n${why}`;
      } else {
        feedback = why;
      }
      show(stage.name, 'todo');
      i = index(stage.onFail ?? stage.name);
    }
  } catch (e: any) {
    logError(`workflow ${wf.command} failed`, e);
    status = `failed: ${e?.message ?? e}`;
  } finally {
    claimed.forEach(releaseInstance);
    // The stages' own sessions are done for good: closed on their agents (the chat's own stays)
    for (const id of createdSessions) {
      if (id !== deps.chatSessionId) {
        deps.pin?.(id, undefined);
        registry.forgetSession(id);
        void sessionManager.closeSession(id);
      }
    }
    // Stages still running or waiting when it ended were stopped there
    for (const [name, s] of statuses) { if (s === 'running' || s === 'waiting') { statuses.set(name, status === 'done' ? 'done' : 'stopped'); } }
    show();
  }
  traceEvent('wf.end', {
    ...traceFields(baseTrace), name: wf.name, status: status.startsWith('failed') ? 'failed' : status.startsWith('stopped') ? 'stopped' : status,
    ms: Date.now() - started, done: done.length, rounds: Object.fromEntries(rounds),
  });
  const line = wf.stages.map(s => `${done.includes(s.name) ? '✓' : '·'} ${s.name}${(rounds.get(s.name) ?? 0) > 1 ? ` (${rounds.get(s.name)} rounds)` : ''}`).join('  ');
  const last = outputs.at(-1);
  // A run that ended on a review loop: its generator's turns ran inside blocks, so its result
  // was never shown in the chat itself. Shown above the footer (markdown: nothing folds it)
  const lastStage = wf.stages.find(s => s.name === last?.stage);
  if (lastStage?.loop === 'review' && last?.text.trim()) { stream.markdown(`\n\n${last.text.trim()}\n`); }
  stream.markdown(`\n\n---\n\n**${wf.name}: ${status}**  ${line}\n`);
  return { metadata: { outcome: { text: last?.text ?? '', error: status.startsWith('failed') ? status : undefined, changedFiles: [...changed] } satisfies TurnOutcome } };
}
