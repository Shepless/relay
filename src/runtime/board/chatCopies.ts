import type { ChatCopy } from '../../shared/contracts/dashboard';
import type { Run } from '../../shared/contracts/orchestration';
import { chatTitle, titleFrom } from '../../shared/title';
import type { JournalStore } from '../store/JournalStore';
import type { Worktrees } from '../worktrees/Worktrees';

export interface ChatCopiesDeps {
  journal: JournalStore;
  runs(): Run[];
  worktrees: Worktrees | undefined;
  /** The job has been added to the project (its work is in). */
  landed(runId: string): boolean;
  /** Something is at work in the job: an agent at a task, a build, its tests. */
  busy(runId: string): boolean;
  /** How adding the job stands, when the owner asked for it (the engine's one record of it). */
  landing(runId: string): ChatCopy['landing'];
}

/**
 * The copies of the project that jobs run from a plain chat work in: not a slice's build (Relay merges those by
 * itself) and not a milestone's (merged when the milestone is). The one place it is decided whether such a job
 * is at work, and whether its copy holds work that is not in the project: Home's Needs you, the Git picture and
 * the counts read this, never their own reckoning. Asked of git, so it is kept a moment (`keepMs`).
 */
export function chatCopies(deps: ChatCopiesDeps, keepMs = 2000): () => Promise<ChatCopy[]> {
  let kept: { at: number; value: Promise<ChatCopy[]> } | undefined;
  const read = async (): Promise<ChatCopy[]> => {
    const { journal, worktrees } = deps;
    if (!worktrees) {
      return [];
    }
    const runs = new Map(deps.runs().map((run) => [run.id, run]));
    const out: ChatCopy[] = [];
    for (const copy of worktrees.list()) {
      const run = copy.runId ? runs.get(copy.runId) : undefined;
      if (copy.state !== 'ready' || copy.kind === 'milestone' || !run || run.specPath || deps.landed(run.id)) {
        continue;
      }
      // (the chat the owner started: a helper's job belongs to the chat its helpers work for)
      let chat = journal.getSession(run.coordinatorSessionId);
      while (chat?.parentSessionId) {
        chat = journal.getSession(chat.parentSessionId);
      }
      if (!chat) {
        continue;
      }
      const landing = deps.landing(run.id) ?? null;
      // (its tests running while it is added are part of adding it, not work of its own: it stays on the list, saying so)
      const adding = landing?.state === 'waiting' || landing?.state === 'adding';
      const working = !adding && (deps.busy(run.id) || ['working', 'starting'].includes(journal.getSession(run.coordinatorSessionId)?.state ?? ''));
      // (only what is not in the project counts: a copy with nothing of its own has nothing to add)
      const left = await worktrees.unmerged(copy.id);
      if (adding) {
        out.push({ runId: run.id, worktreeId: copy.id, chatId: chat.id, title: chatTitle(chat) ?? run.objective.split('\n')[0], job: titleFrom(run.objective), agent: chat.agentName, branch: copy.branch, files: Math.max(1, left?.files.length ?? 0), working: false, at: run.updatedAt, landing });
        continue;
      }
      if (!left || (!left.commits && !left.files.length)) {
        if (working) {
          out.push({ runId: run.id, worktreeId: copy.id, chatId: chat.id, title: chatTitle(chat) ?? run.objective.split('\n')[0], agent: chat.agentName, branch: copy.branch, files: 0, working: true, at: run.updatedAt });
        }
        continue;
      }
      // (with its branch already in the project, only what was left after counts; otherwise all it changed)
      const changed = working ? undefined : left.commits ? await worktrees.diff(copy.id) : { ok: true as const, value: left.files };
      out.push({
        runId: run.id,
        worktreeId: copy.id,
        chatId: chat.id,
        title: chatTitle(chat) ?? run.objective.split('\n')[0],
        job: titleFrom(run.objective),
        agent: chat.agentName,
        branch: copy.branch,
        files: changed?.ok ? changed.value.length : 0,
        working,
        at: run.updatedAt,
        landing,
      });
    }
    return out.sort((a, b) => b.at - a.at);
  };
  return () => {
    const now = Date.now();
    if (!kept || now - kept.at > keepMs) {
      kept = { at: now, value: read().catch(() => []) };
    }
    return kept.value;
  };
}
