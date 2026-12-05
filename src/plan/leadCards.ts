import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { Said, Who } from '../runtime/orchestration/relayActions';
import type { EditScope } from '../shared/contracts/team';
import { MAIN_TARGET } from '../shared/contracts/product';
import { refused, said, type LeadShared } from './leadTypes';

/** A card's steps: what the owner's click does, each through the path its button takes. Kept on the card, so a restart loses nothing. */
export type Step =
  | { do: 'agent_remove'; name: string; scope: EditScope }
  | { do: 'agent_reset'; name: string }
  | { do: 'topic_remove'; name: string }
  | { do: 'chat_delete'; sessionId: string }
  | { do: 'chat_undo'; sessionId: string; path: string }
  | { do: 'tool_remove'; name: string }
  | { do: 'stash_drop'; stash: string }
  | { do: 'copy_discard'; worktreeId: string }
  | { do: 'commit'; message: string }
  | { do: 'settle'; specPath?: string; milestoneId?: string; action: 'switch' | 'allow' }
  | { do: 'project_remove'; work: 'later' | 'merge' | 'discard'; data: 'keep' | 'delete'; name: string }
  | { do: 'slice_delete'; specPath: string }
  | { do: 'milestone_delete'; id: string }
  /** The run recipe's commands allowed as the card showed them; then, when given, the product started, stopped or restarted. */
  | { do: 'run'; start: string; stop: string; then?: 'start' | 'stop' | 'restart'; target?: string }
  /** A one-off operational shell command the owner clicked "Run it" on. */
  | { do: 'command'; command: string; cwd?: string };
/**
 * A card an agent put up for what only the owner's click does (`what`: "remove the agents A and B from tiktok"; `did`:
 * what is true once it is done; `next`: what the agent is told to do then, when there is more). The ONE way an agent's
 * action is put to the owner: never the app's dialog, which a missing window would lose. It waits in the chat and in
 * Needs you until the owner clicks, through a reload or a restart.
 */
export interface OwnerCard {
  act: 'card';
  steps: Step[];
  what: string;
  did: string;
  yes: string;
  no: string;
  next?: string;
}
/** Puts an owner's-click card up in the agent's chat and says, in one line, that it waits for the owner's click. */
export type PutCard = (who: Who, made: Omit<OwnerCard, 'act'>, title: string) => Said;
/** What an agent is told when its card is up: it waits for the owner's click, never "the user did not confirm". */
export const cardWaits = (yes: string) => `Waiting for the owner's click on the card in this chat: only "${yes}" does it, and nothing is done yet. End your turn: what came of it arrives as a message.`;

// ---- Cards: what only the owner's click does -------------------------------------------------------------
export function putCard({ runtime, tell }: LeadShared): PutCard {
  return (who, made, title) => {
    const go: OwnerCard = { act: 'card', ...made };
    const asked = runtime.sessions.askUser(who.sessionId, { title, options: [{ id: 'yes', label: made.yes }, { id: 'no', label: made.no }], context: { ownerGo: go } });
    if (!asked.ok) {
      return refused(asked.detail ?? 'the question could not be put to the user');
    }
    tell(who.sessionId, { kind: 'asked', what: made.what });
    return said(cardWaits(made.yes));
  };
}

export async function doStep({ runtime, plan, rootOf, parts, request }: LeadShared, step: Step): Promise<string | { problem: string | null; output?: string } | null> {
  const root = rootOf();
  switch (step.do) {
    case 'agent_remove':
      return parts?.team?.remove?.(step.name, step.scope).problem ?? (parts?.team?.remove ? null : 'agents cannot be removed here');
    case 'agent_reset':
      return parts?.team?.reset?.(step.name).problem ?? (parts?.team?.reset ? null : 'agents cannot be reset here');
    case 'topic_remove':
      return parts?.topics ? (await parts.topics.remove(step.name)).problem : 'topics cannot be removed here';
    case 'chat_delete':
      return request('session.delete', { sessionId: step.sessionId });
    case 'chat_undo':
      return request('session.undo', { sessionId: step.sessionId, path: step.path });
    case 'tool_remove':
      return parts?.subs ? (await parts.subs.remove(step.name), null) : 'AI tools cannot be removed here';
    case 'stash_drop':
      return root ? request('git.drop', { cwd: root, stash: step.stash }) : 'no project folder is open';
    case 'copy_discard':
      return request('worktree.remove', { worktreeId: step.worktreeId, discard: true });
    case 'commit':
      return root ? request('project.commitFirst', { project: root, message: step.message }) : 'no project folder is open';
    case 'settle':
      return plan.settleFailure({ specPath: step.specPath, milestoneId: step.milestoneId, action: step.action });
    case 'project_remove': {
      const done = parts?.host ? ((await parts.host('host.project.remove', { work: step.work, data: step.data, name: step.name })) as { problem: string | null } | undefined) : undefined;
      return done ? done.problem : 'the project cannot be removed from here';
    }
    // (asked at the click again: it may have gone, or begun to be worked on, since the card was put up)
    case 'slice_delete':
      return plan.deleteSlice(step.specPath, true);
    case 'milestone_delete':
      return plan.deleteMilestone(step.id, true);
    case 'run': {
      plan.allowCommands({ start: step.start, stop: step.stop });
      if (!step.then) {
        return null;
      }
      // (through the Run page's own paths, as an agent: what changed since the card is said, never asked in a dialog)
      const problem = step.then === 'start' ? await plan.runStart(step.target ?? MAIN_TARGET, true) : step.then === 'stop' ? await plan.runStop(true) : await plan.runRestart(true);
      const now = problem || step.then === 'stop' ? undefined : (await plan.runGet()).run;
      return problem ?? (now?.state === 'failed' ? `it could not be started: ${now.reason ?? 'no reason was given'}` : null);
    }
    case 'command': {
      const cwd = step.cwd ? nodePath.resolve(root ?? process.cwd(), step.cwd) : root;
      if (!cwd || !fs.existsSync(cwd)) {
        return { problem: `the folder ${step.cwd ?? '(none)'} does not exist` };
      }
      const ran = await runtime.commands.run({ cwd, command: step.command, timeoutMs: 120_000, tailChars: 4000 });
      const tail = ran.tail.trim();
      if (ran.timedOut) {
        return { problem: 'the command timed out after 2 minutes', output: tail };
      }
      if (ran.code !== 0) {
        return { problem: `the command exited with code ${ran.code ?? 'none'}`, output: tail };
      }
      return { problem: null, output: tail };
    }
  }
}

/** The owner's click on a card: its steps are done, and the agent is told what came of it. */
export function listenForCards(shared: LeadShared): void {
  const { runtime, tell, project } = shared;
  runtime.sessions.onRuntimeAnswer((sessionId, question, answer) => {
    const go = question.payload.ownerGo as OwnerCard | undefined;
    if (go?.act !== 'card' || !('optionId' in answer)) {
      return;
    }
    void (async () => {
      if (answer.optionId !== 'yes') {
        tell(sessionId, { kind: 'card_kept', what: go.what });
        runtime.orchestrator.tellChat(sessionId, `The user chose "${go.no}": nothing was done. Do not ask again unless they tell you to.`);
        return;
      }
      const cmdStep = go.steps.find((step): step is Extract<Step, { do: 'command' }> => step.do === 'command');
      const runStep = go.steps.find((step): step is Extract<Step, { do: 'run' }> => step.do === 'run' && !!step.then);
      if (cmdStep) {
        runtime.journal.upsertItem({ sessionId, turnId: runtime.journal.runningTurn(sessionId)?.id ?? null, kind: 'notice', payload: { noticeKind: 'card_running', text: `Running \`${cmdStep.command}\`…` } });
      } else if (runStep) {
        const verb = runStep.then === 'start' ? 'Starting' : runStep.then === 'stop' ? 'Stopping' : 'Restarting';
        runtime.journal.upsertItem({ sessionId, turnId: runtime.journal.runningTurn(sessionId)?.id ?? null, kind: 'notice', payload: { noticeKind: 'card_running', text: `${verb} ${project()}…` } });
      }
      const problems: string[] = [];
      const outputs: string[] = [];
      for (const step of go.steps) {
        const result = await doStep(shared, step).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
        if (typeof result === 'string') {
          problems.push(result);
        } else if (result) {
          if (result.problem) {
            problems.push(result.problem);
          }
          if (result.output) {
            outputs.push(result.output);
          }
        }
      }
      const problem = problems.length ? problems.join('; ') : null;
      const outputBlock = outputs.length ? `\n\nOutput:\n\`\`\`\n${outputs.join('\n').slice(-4000)}\n\`\`\`` : '';
      tell(sessionId, { kind: 'card_done', did: go.did, problem });
      runtime.orchestrator.tellChat(sessionId, problem ? `The user said "${go.yes}", and it did not all go through: ${problem}${outputBlock}` : `The user said "${go.yes}": ${go.did}.${go.next ? ` ${go.next}` : ''}${outputBlock}`);
    })().catch(() => undefined);
  });
}
