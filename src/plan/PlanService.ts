import { gitText } from '../runtime/git/Git';
import * as path from 'node:path';
import type { Runtime } from '../runtime/Runtime';
import { listRunReceipts } from '../roadmap/Receipts';
import { gitIsAncestorOfMain, loadWorkspaceRoadmap } from '../roadmap/Roadmap';
import { planStore, type PlanStoreLog } from './PlanStore';
import { SIDE_REQUESTS } from '../shared/contracts/slices';
import type { PlanEnv, PlanHost } from './planTypes';
import { productActs } from './planProduct';
import { buildActs, planQueue } from './planBuild';
import { editActs } from './planEdit';
import { planAsk } from './planAsk';
import { pagesActs } from './planPages';
import { planSettle } from './planSettle';
import { leadActs } from './planLead';
import { releaseActs } from './planRelease';
import { viewActs } from './planView';

export { BASELINE_FIX, RUN_NOT_ALLOWED, type PlanEnv } from './planTypes';
export { SLICE_FILES_MAX, planScopeLines, sliceScopeWarnings } from './sliceScope';

/**
 * The Plan tab's side of the host: the roadmap read from the project's `.relay/` files, and what
 * can be done with a slice (build it, tick it off). Every status comes from the
 * files, the job reports and the jobs running now, so it is right after a reload.
 */
export function createPlan(env: PlanEnv, runtime: Runtime, changed: () => void, log?: PlanStoreLog) {
  const { openChat } = { openChat: (sessionId: string) => env.openChat(sessionId) };
  const rootOf = () => env.root();
  // The plan in Relay's store (rule 2): from here on every reading and every change of a moved project's plan goes
  // through it (`loadWorkspaceRoadmap`, `planFiles`). A change to it, whoever made it, is a change to the plan's view
  const store = planStore(runtime, log, () => env.leadAgent());
  env.onDispose(() => store.close());
  env.onDispose(runtime.onChange((event) => event.table === 'plan' && changed()));
  const lead = () => env.leadAgent();
  // (`lean`: for the engine's `needs` view, which reads where each slice stands and no job report or commit: neither is read)
  const load = (root: string, sliceRecordsList = runtime.sliceRecords.list(root), lean = false) => {
    const active = runtime.activeSpecs();
    const merged = new Set<string>();
    const unfinished = new Set<string>();
    for (const record of sliceRecordsList) {
      if (record.state === 'done') {
        merged.add(record.specPath);
      } else {
        unfinished.add(record.specPath);
      }
    }
    return { active, roadmap: loadWorkspaceRoadmap(root, { activeSpecs: new Set(active.map((entry) => entry.specPath.replace(/\\/g, '/'))), ...(lean ? {} : { receipts: listRunReceipts(root), isAncestorOfMain: gitIsAncestorOfMain(root, () => changed()) }), merged, unfinished }) };
  };

  // (set further down, once what settles a finished slice is defined)
  let settleLater: () => void = () => undefined;
  let gitLater: () => Promise<void> = async () => undefined;
  // The roadmap, its specs and the job reports are files: when one changes, the tab reads again
  let timer: NodeJS.Timeout | undefined;
  const touched = () => (timer ??= setTimeout(() => ((timer = undefined), changed(), settleLater(), void gitLater(), drainLater()), 400));
  env.onDispose(env.watchRecords(touched));
  // (a job starting or ending changes which slices are being built)
  // (`baselines`: a project that can now be built starts the slices that waited for that; `slices`: pure slice transitions drain/settle too)
  env.onDispose(runtime.onChange((event) => (event.table === 'runs' || event.table === 'loops' || event.table === 'baselines' || event.table === 'slices') && touched()));

  const queueKept = planQueue(env);
  let drainLater: () => void = () => undefined;

  // Whether the project is in git: there each build has its own copy, so several can run at once
  let inGit = false;
  const lookForGit = async (): Promise<void> => {
    const root = rootOf();
    const top = root && runtime.worktrees ? await runtime.worktrees.repoRootOf(root) : undefined;
    // (a repository with no commit yet has nothing to make a copy from)
    const has = !!top && (await gitText(top, ['rev-parse', '--verify', '--quiet', 'HEAD'])) !== undefined;
    if (inGit !== has) {
      inGit = has;
      changed();
    }
  };
  gitLater = lookForGit;
  void lookForGit();
  // (the deleted old loop's list of finished jobs, left in the state of a project from before: emptied)
  if (env.state.get<unknown[]>('relay.plan.finished')?.length) {
    env.state.set('relay.plan.finished', []);
  }

  const host: PlanHost = {
    env,
    runtime,
    rootOf,
    changed,
    ask: (text, title, what, here) => asking.ask(text, title, what, here),
    load,
    get inGit() {
      return inGit;
    },
    lookForGit,
    start: (specPath, title) => asking.start(specPath, title),
    get queue() {
      return queueKept.queue;
    },
    setQueue: (next) => queueKept.setQueue(next),
    lead,
    openChat,
    store,
    get unticked() {
      return settler.unticked;
    },
    setUnticked: (next) => settler.setUnticked(next),
    planningNow: (key) => asking.planningNow(key),
    asked: () => asking.asked(),
    get handed() {
      return settler.handed;
    },
    calls: {
      runStart: (target, byAgent) => service.runStart(target, byAgent),
      runStop: (byAgent) => service.runStop(byAgent),
      get: () => service.get(),
      spec: (relative) => service.spec(relative),
      tick: (specPath, checked) => service.tick(specPath, checked),
      build: (specPath) => service.build(specPath),
      buildOne: (specPath) => service.buildOne(specPath),
      buildWhenReady: (specPath) => service.buildWhenReady(specPath),
      buildNow: (root, input) => service.buildNow(root, input),
      saveSlice: (input, by) => service.saveSlice(input, by),
      retry: (specPath, before) => service.retry(specPath, before),
      putBack: (specPath, by) => service.putBack(specPath, by),
      notesGo: (specPath) => service.notesGo(specPath),
      retryMilestone: (id) => service.retryMilestone(id),
    },
  };
  const asking = planAsk(host);
  const settler = planSettle(host);
  settleLater = settler.settleSoon;
  // (stopped with the plan: nothing it scheduled runs after the store has closed)
  env.onDispose(() => clearTimeout(timer));
  const service = {
    ...viewActs(host, (root, list) => load(root, list, true)),
    ...buildActs(host),
    ...productActs(host),
    ...editActs(host),
    ...leadActs(host),
    ...releaseActs(host),
    ...asking.acts,
    ...pagesActs(host),
  };
  drainLater = () => void service.drain();
  // A Side Request the engine files by itself (the full test run over its budget, D.6) is saved as any slice is
  runtime.fullRuns.fileRequest = async (project, slice) => {
    const root = rootOf();
    if (!root || path.resolve(project) !== path.resolve(root)) {
      return { problem: `${project} is not this project` };
    }
    const saved = await service.saveSlice({ milestone: SIDE_REQUESTS.id, title: slice.title, plan: slice.plan }, 'Relay');
    return saved.problem || !saved.specPath ? { problem: saved.problem ?? 'it was not saved' } : { specPath: saved.specPath };
  };
  return service;
}
