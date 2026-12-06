import { buildJobView } from '../board/jobView';
import { activityOf, fileHistory } from '../board/activity';
import { stepsOf } from '../core/sliceLog';
import type { ReleaseRecipe } from '../release/recipe';
import type { Handlers, RuntimeDeps } from '../runtimeTypes';
import type { RuntimeHost } from '../runtimeHost';
import type { RequestParts } from './requestParts';
import { coreActivity } from '../sliceEnd';

/** The runtime's answers to project and product requests: the running product, knowledge, copies, git, a slice's changes and activity, usage, releases, answers, jobs and the inbox. */
export function projectRequests(rt: RuntimeHost, deps: RuntimeDeps, _parts: RequestParts) {
  const journal = rt.journal;
  const orchestration = rt.orchestration;
  return {
  // (looked at as it is asked: one started outside Relay is running too, `ProductRuns.standing`)
  'product.get': (params) => rt.product.seen(params.project),
  'product.start': (params) => rt.product.start(params.project, params.target),
  'product.stop': (params) => rt.product.stop(params.project),
  'product.log': (params) => ({ log: rt.product.logOf(params.project) }),
  'product.services': (params) => rt.product.services(params.project),
  'product.serviceLog': async (params) => ({ log: await rt.product.serviceLog(params.project, params.name) }),
  'product.saveRecipe': (params) => rt.product.saveRecipe(params.project, params.recipe),
  'product.startNew': (params) => rt.product.startNew(params.project),
  'product.restartService': async (params) => ({ problem: await rt.product.restartService(params.project, params.name) }),
  'product.refresh': (params) => rt.refresh.now(params.project, params.paths),
  'product.backup': async (params) => ({ problem: (await rt.product.backup(params.project, 'Backed up when you asked')) ?? (rt.product.backsUp(params.project) ? null : 'Relay does not know where this project keeps its data yet.') }),
  'product.restore': async (params) => ({ problem: await rt.product.restore(params.project, params.id) }),
  'knowledge.list': (params) => {
    const session = params.sessionId ? journal.getSession(params.sessionId) : journal.listSessions().at(-1);
    return session ? (deps.knowledgeFor?.(session) ?? []).map((pack) => ({ name: pack.name, summary: pack.summary, hash: pack.hash, characters: pack.text.length })) : [];
  },
  'worktrees.list': () => rt.worktrees?.list() ?? [],
  'worktree.changes': async (params) => {
    const files = await rt.worktrees?.diff(params.worktreeId);
    return files?.ok ? { files: files.value } : (files ?? undefined);
  },
  'run.land': (params) => rt.land(params.runId),
  'git.view': (params) => rt.git.view(params.cwd),
  'git.graph': (params) => rt.git.graph(params.cwd, 150),
  'git.commit': async (params) => (await rt.git.commit(params.cwd, params.hash)) ?? undefined,
  'git.preview': async (params) => {
    const root = await rt.git.repoOf(params.cwd);
    return root ? rt.git.previews(root) : [];
  },
  // (a slice's changes: as merged once it is in, else in its copy as they are now)
  'slice.changes': async (params) => {
    const record = rt.sliceRecords.get(params.project, params.specPath);
    if (!record) {
      return null;
    }
    const merged = async () => (record.mergeCommit ? rt.git.merged(params.project, record.mergeCommit) : null);
    const run = record.runId ? rt.orchestration.getRun(record.runId) : undefined;
    const found = record.state === 'done' ? await merged() : ((run?.worktreeId ? await rt.worktrees?.changes(run.worktreeId) : undefined) ?? (await merged()));
    // (each file headed by who changed it and why, from the record of the work, where it has one: C.3)
    const said = record.runId ? rt.fileChanges.reasons(record.runId) : new Map();
    return found && said.size ? { ...found, files: found.files.map((file) => ((one) => (one ? { ...file, who: one.who, why: one.why } : file))(said.get(file.path))) } : found;
  },
  'slice.activity': (params) => coreActivity(rt, params.project, params.specPath, params.plan) ?? activityOf({ store: rt.orchestration, journal: rt.journal, sliceRecords: rt.sliceRecords, fileChanges: rt.fileChanges }, params.project, params.specPath, params.plan),
  // (its timeline: the same Activity, grouped by its steps, `stepsOf`; a slice of the new core's with its times and goes)
  'slice.steps': (params) => {
    const record = rt.sliceRecords.get(params.project, params.specPath);
    const core = coreActivity(rt, params.project, params.specPath, params.plan);
    return core && record ? stepsOf(core, { events: rt.pipeline.log.of(record.id), now: rt.now(), checks: params.plan?.checks }) : stepsOf(activityOf({ store: rt.orchestration, journal: rt.journal, sliceRecords: rt.sliceRecords, fileChanges: rt.fileChanges }, params.project, params.specPath, params.plan));
  },
  'file.history': (params) => fileHistory({ fileChanges: rt.fileChanges, store: rt.orchestration, specOf: (sliceId) => rt.sliceRecords.specOf(sliceId) }, params.project, params.path),
  'git.job': async (params) => {
    const run = rt.orchestration.getRun(params.runId);
    const described = run?.worktreeId ? await rt.worktrees?.describe(run.worktreeId) : undefined;
    if (!described) {
      return null;
    }
    const last = rt.orchestration.listChecks(params.runId).filter((check) => check.state === 'passed' || check.state === 'failed').at(-1);
    return { ...described, tested: last ? { command: last.command, at: last.endedAt ?? last.startedAt, passed: last.state === 'passed', stamp: last.treeStamp } : null, actions: rt.git.forRun(params.runId) };
  },
  'git.drop': async (params) => {
    const root = await rt.git.repoOf(params.cwd);
    return { problem: root ? await rt.git.drop(root, params.stash) : 'This folder is not in git.' };
  },
  'git.patch': async (params) => {
    const root = await rt.git.repoOf(params.cwd);
    return { patch: (root && (await rt.git.stashPatch(root, params.stash))) || null };
  },
  'worktree.remove': async (params) => (await rt.worktrees?.remove(params.worktreeId, { discard: params.discard })) ?? undefined,
  'usage.get': () => ({ limits: rt.usage.list() }),
  'release.recipe': async (params) => ({ saved: rt.releases.recipe(params.project) ?? null, suggestion: (await rt.releases.suggest(params.project)) ?? null }),
  'release.saveRecipe': async (params) => ({ proved: await rt.releases.saveRecipe(params.project, params.recipe as ReleaseRecipe, params.from) }),
  'release.go': async (params) => ({ problem: await rt.releases.release(params.project, params.milestone) }),
  'release.notYet': (params) => ({ done: rt.releases.notYet(params.project, params.milestone) }),
  'pullRequests.cannot': async (params) => ({ problem: await rt.pullRequests.cannot(params.project) }),
  'pullRequests.check': async () => (await rt.pullRequests.check(), {}),
  'usage.carryOn': async (params) => ({ carriedOn: await rt.carryOnAfterLimit(params.runnerKind) }),
  'usage.refresh': async (params) => {
    const kinds = rt.quietStart ? [] : params.runnerKind ? [params.runnerKind] : rt.runnerKinds();
    await Promise.all(kinds.map((kind) => rt.usage.refresh(kind, { force: true })));
    return { limits: rt.usage.list() };
  },
  'answers.list': () => rt.consents.list(),
  'answers.remove': (params) => {
    rt.consents.remove(params.key);
    return {};
  },
  'runs.list': () => orchestration.listRuns(),
  'job.view': (params) => buildJobView(journal, orchestration, params.runId),
  'run.get': (params) => {
    const run = orchestration.getRun(params.runId);
    return (
      run && {
        run,
        tasks: orchestration.listTasks(run.id),
        dispatches: orchestration.listRunDispatches(run.id),
        gates: orchestration.listRunGates(run.id),
        checks: orchestration.listChecks(run.id),
        reviews: orchestration.listReviews(run.id),
        loops: orchestration.listLoops(run.id),
        worktree: (run.worktreeId ? rt.worktrees?.get(run.worktreeId) : undefined) ?? null,
      }
    );
  },
  'inbox.list': (params) => orchestration.inbox(params.to, { unreadOnly: params.unreadOnly, afterSequence: params.afterSequence }),
  } satisfies Partial<Handlers>;
}
