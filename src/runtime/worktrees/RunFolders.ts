import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Run, Task } from '../../shared/contracts/orchestration';
import type { SessionManager } from '../sessions/SessionManager';
import { Consents } from '../store/Consents';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { RuntimeLog } from '../store/StoreCore';
import type { Milestones } from '../slices/Milestones';
import type { Worktrees } from './Worktrees';

export type WorktreeChoice = 'run' | 'current' | 'new';

/**
 * Decides where a worker runs (brief, section 10.1). By default every run has one worktree of its
 * own, made the first time a worker needs it and shared by the run's workers. `current` is the
 * explicit ask to work in the coordinator's own folder; `new` gives one task a worktree to itself.
 * A folder that is not in git is worked in place, with a warning that parallel runs are unsafe.
 */
export class RunFolders {
  /** One creation per run, however many workers ask at once. */
  private readonly creating = new Map<string, Promise<{ cwd: string; worktreeId: string | null }>>();

  constructor(
    private readonly deps: {
      worktrees: Worktrees | undefined;
      store: OrchestrationStore;
      journal: JournalStore;
      sessions: SessionManager;
      consents: Consents;
      log: RuntimeLog;
      /** The milestones of the slice workflow: a job for a slice works on `slice/<name>`, cut from and merged into its milestone's own worktree. */
      milestones?: () => Milestones | undefined;
    },
  ) {}

  async folderFor(input: { run: Run; task: Task; coordinator: Session; worktree: WorktreeChoice }): Promise<{ cwd: string; worktreeId: string | null }> {
    const { coordinator, run } = input;
    const here = { cwd: coordinator.cwd ?? process.cwd(), worktreeId: coordinator.worktreeId };
    if (input.worktree === 'current' || !this.deps.worktrees) {
      return here;
    }
    if (input.worktree === 'new') {
      return this.make(input, input.task.title, null);
    }
    const existing = this.deps.store.getRun(run.id)?.worktreeId;
    const known = existing ? this.deps.worktrees.get(existing) : undefined;
    if (known?.state === 'ready') {
      return { cwd: this.inside(known.repoRoot, known.path, here.cwd), worktreeId: known.id };
    }
    let pending = this.creating.get(run.id);
    if (!pending) {
      pending = this.make(input, run.objective, run.id).finally(() => this.creating.delete(run.id));
      this.creating.set(run.id, pending);
    }
    return pending;
  }

  private async make(input: { run: Run; coordinator: Session }, label: string, runId: string | null): Promise<{ cwd: string; worktreeId: string | null }> {
    const { coordinator, run } = input;
    const worktrees = this.deps.worktrees as Worktrees;
    const here = { cwd: coordinator.cwd ?? process.cwd(), worktreeId: coordinator.worktreeId };
    const repoRoot = await worktrees.repoRootOf(here.cwd);
    if (!repoRoot) {
      // Said once per run, in the coordinator's chat
      this.deps.journal.upsertItem({ sessionId: coordinator.id, itemId: `no-git:${run.id}`, kind: 'notice', payload: { noticeKind: 'no_git', text: 'This folder is not in git, so this run works in place. Running another run here at the same time is not safe.' } });
      this.deps.log.info('worktree.in_place', { runId: run.id });
      return here;
    }
    // A job for a roadmap slice: on the slice's own branch, cut from its milestone's branch and merged back
    // into it (never into the user's checkout). Anything else works on a branch from the project as it is.
    const milestones = runId && run.specPath ? this.deps.milestones?.() : undefined;
    const milestone = milestones && run.specPath ? milestones.forSpec(here.cwd, run.specPath) : undefined;
    const home = milestones && milestone ? await milestones.ensure(here.cwd, milestone) : undefined;
    if (home && !home.ok) {
      throw new Error(home.detail);
    }
    const slice = run.specPath ? path.posix.basename(run.specPath.replace(/\\/g, '/')).replace(/\.md$/i, '') : '';
    const made = await worktrees.create(home?.ok ? { folder: here.cwd, label, runId: run.id, branch: `slice/${slice}`, targetId: home.value.worktree.id } : { folder: here.cwd, label, runId: run.id });
    if (!made.ok) {
      throw new Error(made.detail);
    }
    if (runId) {
      this.deps.store.setRunWorktree(runId, made.value.id);
    }
    if (made.value.step === 'setup_needs_consent') {
      const setup = worktrees.settingsOf(made.value.repoRoot).setup as string;
      this.deps.sessions.askUser(coordinator.id, {
        title: `This project's worktrees have a setup command:\n\n${setup}\n\nRun it in the new worktree?`,
        options: [
          { id: 'always', label: 'Always run it in this project' },
          { id: 'once', label: 'Run it this once' },
          { id: 'no', label: 'Do not run it' },
        ],
        context: { consent: { key: Consents.commandKey('setup', made.value.repoRoot, setup), label: `Run "${setup}" in new worktrees of ${path.basename(made.value.repoRoot)}`, worktreeId: made.value.id } },
      });
    }
    return { cwd: this.inside(made.value.repoRoot, made.value.path, here.cwd), worktreeId: made.value.id };
  }

  /** The coordinator's folder, carried over into the worktree (a chat can run in a subfolder of its repository). */
  private inside(repoRoot: string, worktreePath: string, folder: string): string {
    const relative = path.relative(repoRoot, folder);
    return relative && !relative.startsWith('..') ? path.join(worktreePath, relative) : worktreePath;
  }
}
