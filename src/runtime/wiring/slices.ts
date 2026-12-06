import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { Checks } from '../checks/Checks';
import { withCheckCommand } from '../checks/projectCheck';
import { proofOf as coreProofOf } from '../core/sliceLog';
import { proofOf } from '../board/delivered';
import type { OrchestratorDeps } from '../orchestration/orchestratorTypes';
import { recordsRoot } from '../records';
import type { PullRequestsDeps } from '../release/PullRequests';
import type { ReleasesDeps } from '../release/releasesTypes';
import { checkFoundIn, findCheckAsk } from '../replyParsing';
import type { SliceRecordsDeps } from '../slices/sliceRecordsTypes';
import type { RuntimeLog } from '../store/StoreCore';
import type { GitRunner } from '../git/Git';
import type { RunFolders } from '../worktrees/RunFolders';
import type { RuntimeHost } from '../runtimeHost';
import type { RuntimeDeps } from '../runtimeTypes';
import { sliceEnded, retireSliceResults } from '../sliceEnd';
import { coreOf } from '../landing/settle';
import { endSliceQuestions } from '../openQuestions';

/** What the orchestrator is given: the store, the sessions, the agents and the folder each job works in. */
export function orchestratorDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog; folders: RunFolders }): OrchestratorDeps {
  const { log, folders } = parts;
  return {
    journal: rt.journal,
    store: rt.orchestration,
    sessions: rt.sessions,
    processes: rt.processes,
    log,
    agents: () => deps.agents?.() ?? [],
    folderFor: (input) => folders.folderFor(input),
    worktrees: rt.worktrees,
    limits: deps.limits,
    knowledgeForTask: deps.knowledgeForTask,
    questions: rt.sliceQuestions,
    titleOf: (specPath) => {
      // (the slice's own project: where its record is kept)
      const project = rt.core.get<{ project: string }>('SELECT project FROM slices WHERE spec_path = ? ORDER BY updated_at DESC LIMIT 1', specPath)?.project;
      return project ? deps.slicePlan?.(project, specPath)?.title : undefined;
    },
  };
}

/**
 * A project's test command that could not even start here: an agent reads the project and says what its developers
 * run, and what a copy needs linked to run it. Relay keeps both in the project's `.relay/` (committed by itself).
 */
export function findCheck(rt: RuntimeHost, deps: RuntimeDeps): NonNullable<Checks['findCheck']> {
  return async ({ project, command, output }) => {
    const said = await rt.askAside(deps, project, findCheckAsk(command, output, rt.worktrees?.settingsOf(project).link ?? []));
    const found = said === undefined ? undefined : checkFoundIn(said);
    if (!found) {
      return undefined;
    }
    const rulesFile = nodePath.join(recordsRoot(project), 'rules.md');
    const settingsFile = nodePath.join(recordsRoot(project), 'worktrees.json');
    const before = (file: string) => {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    };
    const rules = before(rulesFile);
    const settings = before(settingsFile);
    await fs.promises.mkdir(nodePath.dirname(rulesFile), { recursive: true });
    await fs.promises.writeFile(rulesFile, withCheckCommand(rules ?? '', found.command));
    const linked = (await rt.worktrees?.addLinks(project, found.link)) ?? [];
    rt.core.log.info('check.command_found', { project, was: command, now: found.command, linked: linked.join(', ') });
    void rt.worktrees?.keepRelay(project).catch(() => false);
    const undo = async () => {
      for (const [file, text] of [[rulesFile, rules], [settingsFile, settings]] as const) {
        await (text === undefined ? fs.promises.rm(file, { force: true }) : fs.promises.writeFile(file, text));
      }
      rt.core.log.info('check.command_undone', { project, was: found.command });
      void rt.worktrees?.keepRelay(project).catch(() => false);
    };
    return { command: found.command, undo };
  };
}

/** What the slices' records are given: their jobs, copies and chats, and what a slice's end and merge set off. */
export function sliceRecordsDeps(rt: RuntimeHost, parts: { log: RuntimeLog }): SliceRecordsDeps {
  const { log } = parts;
  return {
    core: rt.core,
    store: rt.orchestration,
    journal: rt.journal,
    log,
    pullRequestOf: (runId) => rt.pullRequests.of(runId),
    holdsWork: (runId) => rt.holdsWork(runId),
    chatBusy: (sessionId) => rt.chatBusy(sessionId),
    headOf: async (runId) => {
      const run = rt.orchestration.getRun(runId);
      const worktree = run?.worktreeId ? rt.worktrees?.get(run.worktreeId) : undefined;
      const head = worktree?.state === 'ready' ? await rt.gitRunner.run(worktree.path, ['rev-parse', '--short', 'HEAD']) : undefined;
      return head?.code === 0 ? head.stdout.trim() : undefined;
    },
    ended: (record) => void sliceEnded(rt, record).catch(() => log.warn('slice.result_failed', { sliceId: record.id })),
    ofCore: (record) => coreOf(rt, record),
    // (a slice stopped, put back to Planned or merged: what its job asked the owner is withdrawn everywhere)
    questionsEnd: (record, why) => endSliceQuestions(rt, record.specPath, why),
    supersede: (project, specPath, keepRunId) => {
      // An earlier build of the slice, never merged: the merged one replaces it
      const runs = rt.orchestration.listRuns();
      for (const run of runs.filter((candidate) => candidate.id !== keepRunId && candidate.specPath?.replace(/\\/g, '/') === specPath && candidate.worktreeId && rt.orchestration.landedAt(candidate.id) === null && rt.journal.getSession(candidate.coordinatorSessionId)?.cwd === project)) {
        // (once: it is asked from every record's change and every sync, and a removal under way is not begun again)
        const copy = run.worktreeId as string;
        if (rt.holdsWork(run.id) && !rt.activity.busy(run.id) && !rt.superseding.has(copy)) {
          rt.superseding.add(copy);
          void rt.worktrees
            ?.remove(copy, { discard: true, superseded: true })
            .catch(() => undefined)
            .finally(() => rt.superseding.delete(copy));
        }
      }
      // (and what an earlier job's chat said of its failure is cleared: the slice is merged now)
      retireSliceResults(rt, project, specPath, keepRunId, 'merged', runs);
    },
  };
}

/** What pull-request mode is given: a slice's copy, how its pull request describes it, and what its end sets off. */
export function pullRequestsDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog; gitRunner: GitRunner }): PullRequestsDeps {
  const { log, gitRunner } = parts;
  return {
    core: rt.core,
    git: gitRunner,
    log,
    exec: deps.exec,
    copyOf: (runId) => {
      const run = rt.orchestration.getRun(runId);
      const record = rt.sliceRecords.ofRun(runId);
      const worktree = run?.worktreeId ? rt.worktrees?.get(run.worktreeId) : undefined;
      return record && worktree?.state === 'ready' ? { path: worktree.path, branch: worktree.branch, project: record.project, specPath: record.specPath } : undefined;
    },
    describe: (runId) => {
      const record = rt.sliceRecords.ofRun(runId);
      const plan = record ? rt.slicePlanOf?.(record.project, record.specPath) : undefined;
      const ruled = record ? rt.sliceRecords.checks(record.project, record.specPath) : [];
      const said = (rt.orchestration.listTasks(runId).filter((task) => task.role === 'build' && typeof (task.result as { doesNow?: unknown } | null)?.doesNow === 'string').at(-1)?.result as { doesNow?: string } | undefined)?.doesNow;
      return {
        title: plan?.title ?? (record ? nodePath.posix.basename(record.specPath).replace(/\.md$/i, '') : 'A slice'),
        asked: plan?.outcome ?? null,
        doesNow: record?.doesNow ?? said ?? null,
        proof: (record && rt.pipeline.owns(record.id) ? coreProofOf(rt.pipeline.log.of(record.id)) : proofOf(rt.orchestration, runId, { met: ruled.filter((check) => check.status === 'met').length, total: ruled.length })) || null,
        files: [...rt.fileChanges.reasons(runId)].map(([path, reason]) => ({ path, why: reason.why })),
      };
    },
    failed: (runId, text) => {
      rt.orchestration.setLanding(runId, { state: 'blocked', files: [], text });
      rt.sliceRecords.sync();
    },
    // (a slice of the new core: its pipeline is told, and says what its pull request came to in its own event list)
    closed: (runId) => (rt.sliceRecords.sync(), rt.pipeline.look(runId)),
    bringIn: (runId) => (rt.pipeline.ownsRun(runId) ? rt.pipeline.advance(rt.sliceRecords.ofRun(runId)?.id as string) : Promise.resolve()),
  };
}

/** What the releases are given: the roadmap, each merged slice as it is said, and where a release is told. */
export function releasesDeps(rt: RuntimeHost, deps: RuntimeDeps, parts: { log: RuntimeLog; gitRunner: GitRunner }): ReleasesDeps {
  const { log, gitRunner } = parts;
  return {
    core: rt.core,
    state: rt.projectState,
    git: gitRunner,
    commands: rt.commands,
    log,
    roadmap: (project) => deps.roadmapFor?.(project),
    tagOf: (project, ids) => rt.milestoneTags.of(project, ids),
    slice: (project, specPath) => {
      const milestone = deps.roadmapFor?.(project)?.find((candidate) => candidate.slices.includes(specPath));
      const record = rt.sliceRecords.get(project, specPath);
      // (merged: its record says done; one finished before slices had records, when its roadmap has it ticked)
      if (record ? record.state !== 'done' : !milestone?.ticked?.includes(specPath)) {
        return undefined;
      }
      const plan = rt.slicePlanOf?.(project, specPath);
      return { title: milestone?.titles?.[specPath] ?? plan?.title ?? nodePath.posix.basename(specPath).replace(/\.md$/i, ''), doesNow: record?.doesNow ?? null, reverts: !!plan?.reverts, follows: !!plan?.follows };
    },
    byItself: (project) => deps.releaseByItself?.(project) === true,
    ask: (project, text) => rt.askAside(deps, project, text),
    // (said afterwards, as a note of Relay's in the project's chat: it asks nothing)
    said: (project, id, text) => {
      if (rt.projectChats.post(project, { id, text, actions: [] })) {
        rt.projectChats.settle(project, id, { state: 'done' });
      }
    },
  };
}
