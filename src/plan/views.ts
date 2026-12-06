import type { Runtime } from '../runtime/Runtime';
import { ViewHub, type ViewDef } from '../runtime/views/ViewHub';
import type { ProductView } from '../shared/contracts/product';
import type { StoreTable } from '../shared/contracts/runtimeApi';
import type { HostRequestName } from '../shared/contracts/webviewProtocol';
import type { NeedsView } from './needsView';

/**
 * What the plan is read from (`PlanService.get` and the rules it calls): the slices and their jobs, checks and reviews,
 * the chats that build them and the questions those ask, the copies, milestones and releases, the product's run, the
 * baselines, the plan's own rows and the project's state. Not a reply's turns or steps, the agents' processes, usage,
 * messages, knowledge or git's own log: each of those changes many times a minute and none is on the plan.
 */
/** How often a git view is looked at again while shown, with nothing said: a backstop to the watch on `.git`. */
export const GIT_BACKSTOP_MS = 30_000;

/**
 * How often the Dashboard is made again while shown, with nothing said: "Your turn" depends on the time (a quiet chat
 * leaves it after `chatsDoneAfterMs`), and time passing changes no table.
 */
export const DASHBOARD_REFRESH_MS = 60_000;

/**
 * A chat's change that is only how full its agent's memory is (`runner.context`, written at each reading of its use,
 * many times a turn): only the chat itself shows it (its memory ring). The plan, the Dashboard and the project's chat
 * are not made again for it: the plan was made again several times a minute for it while agents worked, at its
 * rest's limit, with no window open (tiktok, wan-editor, 2026-11-30).
 */
export const contextOnly = (event: { table: string; kind?: string }): boolean => event.table === 'sessions' && event.kind === 'context';

/**
 * A permission Relay allowed or refused by itself (`settled: 'auto'` on its notice): neither the plan nor the Dashboard
 * shows one, and nearly every question written while agents work is one (3,433 of 3,462 on 2026-12-06, M19/i1).
 */
export const autoSettled = (event: { table: string; settled?: string }): boolean => event.table === 'items' && event.settled === 'auto';

/**
 * What the engine's `needs` view is read from (src/plan/needsView.ts): the plan's slices, milestones (and their
 * releases), its own rows and the jobs that build it; the chats, their replies and questions, the decisions asked in
 * their jobs, and the usage limits.
 */
export const NEEDS_TABLES: readonly StoreTable[] = ['slices', 'milestones', 'plan', 'runs', 'tasks', 'dispatches', 'loops', 'gates', 'sessions', 'turns', 'items', 'usage_limits'];

export const PLAN_TABLES: readonly StoreTable[] = ['sessions', 'items', 'runs', 'tasks', 'dispatches', 'checks', 'reviews', 'loops', 'review_findings', 'worktrees', 'slices', 'milestones', 'product_runs', 'project_state', 'baselines', 'plan'];

/**
 * The views Relay's screens are kept current with (docs/plans/relay-app.md, A.6), the same in VS Code and in the app.
 * Each is made by the very handler that answers the screen's request for it, so nothing about what a screen says
 * moves here: only how often it is made (once, for every window) and how much of it is sent (what changed).
 */
export function screenViews(parts: { runtime: Runtime; handler(name: HostRequestName): ((params: object) => Promise<unknown>) | undefined; productView?: () => ProductView | undefined; needs?: () => NeedsView | undefined }, log?: { warn(event: string, facts?: unknown): void; info?(event: string, facts?: unknown): void }): ViewHub {
  const { runtime } = parts;
  const runtimeValue = async (name: 'dashboard.get' | 'proposals.list' | 'sessions.list') => {
    const answer = await runtime.request(name, {});
    return answer.ok ? answer.value : undefined;
  };
  const host = (name: HostRequestName) => () => parts.handler(name)?.({});
  /** A view of one thing: its handler, given what follows the colon of the view's name as `key`. */
  const hostOf = (name: HostRequestName, key: string) => (of?: string) => (of ? parts.handler(name)?.({ [key]: of }) : undefined);
  // What the plan and the lists of chats show of a chat's items is its questions, its summary, what was first asked
  // and the step its agent is on: never the text of a reply or a thought as it is written, many times a second. When
  // the reply ends its turn and its chat change, and they are made again then (docs/plans/performance.md, item 14)
  const written = (event: { table: string; op: string; kind?: string }) => event.table === 'items' && event.op === 'update' && (event.kind === 'assistant_message' || event.kind === 'reasoning');
  // (the Dashboard's lists say what a chat asked, whether it waits and how it ended: never each step of a reply, and an
  // agent's every tool call made it again, reading every chat. Its line of what a reply is doing is made again when the
  // reply ends or asks something. The owner's morning, docs/plans/performance.md)
  const stepOnly = (event: { table: string; op: string; kind?: string; settled?: string }) => written(event) || (event.table === 'items' && event.kind === 'tool_call') || contextOnly(event) || autoSettled(event);
  const defs: Record<string, ViewDef> = {
    // (a job starting or ending changes where its slice stands; a question asked in a chat is an item: of a chat's
    // items only its questions count)
    // (the tables `PlanService.get` reads, and no other: not a reply's turns, the agents' processes or usage)
    plan: { build: host('host.plan.get'), tables: PLAN_TABLES, unless: (event) => (event.table === 'items' && event.kind !== 'question') || contextOnly(event) || autoSettled(event), topics: ['plan', 'team'], everyMs: 250 },
    // (the tables `buildDashboard`, `stoppedByLimit` and the usage rows are read from, and no other)
    dashboard: { build: () => runtimeValue('dashboard.get'), tables: ['sessions', 'turns', 'items', 'runs', 'tasks', 'dispatches', 'gates', 'checks', 'reviews', 'loops', 'usage_limits'], unless: stepOnly, everyMs: 250, refreshMs: DASHBOARD_REFRESH_MS },
    // (the project's own chat: which one it is, made the first time the Project page asks)
    projectChat: { build: host('host.project.chat'), tables: ['sessions'], unless: contextOnly, topics: ['team'], everyMs: 1000 },
    proposals: { build: () => runtimeValue('proposals.list'), tables: ['proposals'] },
    sessions: { build: () => runtimeValue('sessions.list'), tables: ['sessions'], unless: contextOnly, everyMs: 250 },
    subs: { build: host('host.subs.get'), tables: ['usage_limits', 'sessions'], unless: contextOnly, topics: ['subs', 'team'], everyMs: 500 },
    // (its figures of use, how often each topic was given to agents, come from the store as agents are given topics)
    knowledge: { build: host('host.knowledge.get'), tables: ['knowledge_deliveries'], topics: ['knowledge', 'team'], everyMs: 1000 },
    team: { build: host('host.team.get'), topics: ['team', 'subs', 'knowledge'] },
    // (what it checks is kept for 20 s; and some of it, the owner's uncommitted changes and branch, changes with no
    // word to Relay: looked at again every 25 s while shown)
    setup: { build: host('host.setup.get'), topics: ['setup', 'team', 'plan'], refreshMs: 25_000 },
    health: { build: host('host.health.get'), topics: ['health'] },
    // (adding this project: the look's rows as they finish, and the proving's steps as its baseline moves on)
    adding: { build: host('host.adding.get'), tables: ['baselines'], topics: ['adding', 'plan'], everyMs: 300 },
    // (Settings' table: the standing answers)
    settingsTables: {
      build: async () => {
        const answers = await runtime.request('answers.list', {});
        return { answers: answers.ok ? answers.value : [] };
      },
      tables: ['standing_answers'],
      everyMs: 1000,
    },
    // (the Git page's Worktrees tab: the jobs' copies still kept)
    worktrees: {
      build: async () => {
        const worktrees = await runtime.request('worktrees.list', {});
        return worktrees.ok ? worktrees.value.filter((worktree) => worktree.state !== 'removed') : [];
      },
      tables: ['worktrees'],
      everyMs: 1000,
    },
    // (whether it is up changes with no word to Relay, started or stopped outside it: looked at again every few seconds while shown)
    product: { build: host('host.run.get'), tables: ['product_runs', 'milestones', 'worktrees', 'slices'], everyMs: 1000, refreshMs: 10_000 },
    // Store-backed product state (no `lsof` or `docker compose` probes, no timer) for background engine notification watches
    ...(parts.productView ? { productState: { build: () => parts.productView?.(), tables: ['product_runs'], everyMs: 250 } } : {}),
    // What needs the owner, for the engine's watch on it (src/plan/needsView.ts): no window shows it. Made again as the
    // Dashboard is, a quiet chat leaving "Your turn" with time included
    ...(parts.needs ? { needs: { build: () => parts.needs?.(), tables: NEEDS_TABLES, unless: stepOnly, topics: ['plan'], everyMs: 250, refreshMs: DASHBOARD_REFRESH_MS } } : {}),
    // (the product's services change by themselves, a container stopping: looked at again every few seconds while shown)
    productServices: { build: host('host.run.services'), tables: ['product_runs'], everyMs: 1000, refreshMs: 5000 },
    // (a service's log, followed while shown)
    'serviceLog:': { build: hostOf('host.run.serviceLog', 'name'), everyMs: 1000, refreshMs: 2000 },
    // (git changes outside Relay too, a stash made in a terminal: made again when the project's `.git` says so, the topic
    // 'git' told by the engine's watch on its HEAD and refs, with a look every 30 s as a backstop)
    git: { build: host('host.git.get'), tables: ['git_actions', 'worktrees'], topics: ['git'], refreshMs: GIT_BACKSTOP_MS },
    gitGraph: { build: host('host.git.graph'), tables: ['git_actions', 'worktrees', 'runs'], topics: ['git'], everyMs: 1000, refreshMs: GIT_BACKSTOP_MS },
    // Views of one thing, by what follows the colon: a slice by its plan's path, a job by its id
    'history:': { build: hostOf('host.plan.history', 'specPath'), tables: ['slices'], topics: ['plan'] },
    // (a slice's timeline: what its agents read and ran is in their chats' items, which change all the time: looked at every few seconds)
    'steps:': { build: hostOf('host.slice.steps', 'specPath'), tables: ['slices', 'runs', 'tasks', 'dispatches', 'checks', 'reviews', 'loops', 'file_changes', 'review_findings'], topics: ['plan'], everyMs: 1000, refreshMs: 4000 },
    'fileHistory:': { build: hostOf('host.file.history', 'path'), tables: ['file_changes', 'slices'], topics: ['plan'], everyMs: 1000 },
    'given:': { build: hostOf('host.plan.knowledge', 'specPath'), tables: ['knowledge_deliveries', 'slices'], topics: ['plan', 'knowledge'] },
    // (what slices cost, by what follows the colon: `milestones`, `report:<milestone id>`, `slice:<spec path>`; made again when a slice changes, a merge among them)
    'efficiency:': {
      build: (of?: string) => runtime.sliceRecords.efficiency.answer(of),
      tables: ['slices'],
      everyMs: 1000,
    },
    // (what was looked into and decided for a milestone, by what follows the colon: "<project>:<milestone id>"; its helpers' state and tokens are in dispatches and turns)
    'trace:': { build: (of?: string) => (of ? runtime.sliceRecords.trace.answerFor(of) : undefined), tables: ['investigations', 'decisions', 'dispatches', 'turns'], everyMs: 500 },
    'job:': {
      build: async (runId?: string) => {
        if (!runId) {
          return undefined;
        }
        const answer = await runtime.request('job.view', { runId });
        return answer.ok ? answer.value : null;
      },
      tables: ['runs', 'tasks', 'dispatches', 'checks', 'reviews', 'loops', 'gates', 'sessions', 'items'],
      unless: (event) => contextOnly(event) || written(event),
      everyMs: 500,
    },
    // (a slice's changes, line by line: while it is built its copy changes with no word to Relay, so looked at again every few seconds)
    'changes:': { build: hostOf('host.slice.changes', 'specPath'), tables: ['slices', 'worktrees', 'git_actions'], topics: ['plan'], everyMs: 1500, refreshMs: 5000 },
    'gitJob:': { build: hostOf('host.git.job', 'runId'), tables: ['git_actions', 'worktrees', 'checks'], topics: ['git'], everyMs: 1000, refreshMs: GIT_BACKSTOP_MS },
  };
  return new ViewHub(defs, log);
}
