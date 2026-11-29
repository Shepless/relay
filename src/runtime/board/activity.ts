import { stepTitle } from '../../shared/steps';
import type { ActivityEntry, ActivityKind, ActivityPart, FileHistoryRow } from '../../shared/contracts/slices';
import type { Item, Session } from '../../shared/contracts/journal';
import type { Dispatch, Loop, Run, Task } from '../../shared/contracts/orchestration';
import { isWorking } from '../activity';
import type { FileChanges } from '../slices/FileChanges';
import type { SliceRecords } from '../slices/SliceRecords';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { activityOf as doingOf } from './dashboard';

export interface ActivityDeps {
  store: OrchestrationStore;
  journal: JournalStore;
  sliceRecords: SliceRecords;
  fileChanges: FileChanges;
}

type Actor = ActivityEntry['actors'][number];

const RELAY: Actor = { name: 'Relay', sessionId: null };
const YOU: Actor = { name: 'You', sessionId: null };
const words = (text: string): ActivityPart => ({ words: text });
const name = (text: string): ActivityPart => ({ name: text });
const plainOf = (parts: ActivityPart[]) => parts.map((part) => ('words' in part ? part.words : 'name' in part ? part.name : 'code' in part ? part.code : 'commit' in part ? part.commit : `+${part.added} −${part.removed}`)).join('');
const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const firstLine = (text: string) => text.split('\n').find((line) => line.trim())?.trim() ?? '';
/** "A", "A and B", "A, B and C", as names. */
const names = (list: string[]): ActivityPart[] => list.flatMap((one, index) => [...(index === 0 ? [] : [words(index === list.length - 1 ? ' and ' : ', ')]), name(one)]);
const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

/** The kinds of a step's tool that are "every step": files read and commands run (never thinking, never the agent's own writing). */
const EVERY = new Set(['read', 'search', 'fetch', 'execute']);

/**
 * A slice's Activity (stage 3, full visibility; docs/plans/relay-app.md, C.5 and the stage 3 decisions): the one
 * function that says what happened to a slice, in order, under the step it happened in. It is read from the engine's
 * own records only (the slice's events, its jobs' tasks with their briefs, the goes at them, the files changed with
 * their reasons, the test runs, the reviews and the evidence), so it is the same after a restart and after the chats
 * are deleted. What one round of reviewers said is one entry. The steps behind the entries (each file read and each
 * command run, from the agents' chats while they are kept) are entries of kind 'step', placed before the entry they
 * led to. Agents' thinking is never in it.
 */
export function activityOf(deps: ActivityDeps, project: string, specPath: string, plan?: { /** The plan as agreed (markdown). */ text: string; checks: number; agreed: boolean }): ActivityEntry[] {
  const { store, journal, sliceRecords, fileChanges } = deps;
  const record = sliceRecords.get(project, specPath);
  if (!record) {
    return [];
  }
  const events = sliceRecords.history(project, specPath);
  const runIds = [...new Set([...events.map((event) => event.runId), record.runId].filter((id): id is string => !!id))];
  const runs = runIds.map((id) => store.getRun(id)).filter((run): run is Run => !!run).sort((a, b) => a.createdAt - b.createdAt);
  const revisions = sliceRecords.revisions(project, specPath);
  const out: (ActivityEntry & { order: number })[] = [];
  const kept = (sessionId: string | null | undefined) => (sessionId && journal.getSession(sessionId) && !journal.isInternal(sessionId) ? sessionId : null);
  const add = (entry: { at: number; step: string; try?: number; kind: ActivityKind; actors: Actor[]; parts: ActivityPart[]; detail?: ActivityEntry['detail']; links?: ActivityEntry['links'] }) =>
    out.push({ try: 1, detail: null, links: {}, ...entry, text: plainOf(entry.parts), order: out.length });

  for (const [index, run] of runs.entries()) {
    const tryOf = (at: number) => fileChanges.tryOf(run.id, at);
    const lead = journal.getSession(run.coordinatorSessionId);
    const loops = store.listLoops(run.id).filter((loop) => loop.kind === 'review_loop');
    if (index === 0 && plan) {
      add({ at: run.createdAt, step: 'Plan', kind: 'plan', actors: [plan.agreed ? YOU : RELAY], parts: [words(`${plan.agreed ? 'agreed the plan' : 'took the plan'}${plan.checks ? ` · ${plan.checks} check${plan.checks === 1 ? '' : 's'}` : ''}`)], detail: plan.text.trim() ? { text: plan.text } : null });
    }
    // Relay hands the build to the agent in charge, with its brief (what its chat was asked that names the plan, or the job's own words)
    const brief = lead ? journal.listItems(lead.id).find((item) => item.kind === 'user_message' && item.createdAt >= run.createdAt - 1000 && String(item.payload.text ?? '').includes(specPath))?.payload.text : undefined;
    add({ at: run.createdAt, step: 'Build', kind: 'handover', actors: [RELAY], parts: [words('handed the build to '), name(lead?.agentName ?? 'its lead')], detail: { text: typeof brief === 'string' ? brief : run.objective } });
    const tasks = store.listTasks(run.id).sort((a, b) => a.createdAt - b.createdAt);
    const builds = tasks.filter((task) => task.role === 'build');
    const loopOf = (task: Task): Loop | undefined => loops.find((loop) => ((loop.config.tasks as string[] | undefined) ?? []).includes(task.id)) ?? loops.filter((loop) => loop.createdAt <= task.createdAt).at(-1);
    const builder = (task: Task) => store.listDispatches(task.id).at(-1);
    for (const [at, task] of builds.entries()) {
      const loop = loopOf(task);
      const caller = loop ? journal.getSession(loop.callerSessionId) : lead;
      const reviewers = (((loop?.config.progress as { input?: { reviewers?: { agent: string }[] } } | undefined)?.input?.reviewers ?? []) as { agent: string }[]).map((one) => one.agent);
      const who = builder(task)?.agentName ?? 'its builder';
      const n = tryOf(task.createdAt);
      const fixing = /: address the review \(round \d+\)$/.test(task.title) ? 'review' : /: fix the failing check \(round \d+\)$/.test(task.title) ? 'tests' : undefined;
      if (fixing) {
        add({ at: task.createdAt, step: fixing === 'review' ? 'Code Review' : 'Test', try: Math.max(1, n - 1), kind: 'sentback', actors: [RELAY], parts: [words('sent it back to '), name(who), words(` · try ${n}${loop ? ` of ${loop.maxRounds}` : ''}`)], detail: { text: task.spec } });
      } else {
        add({ at: task.createdAt, step: 'Build', try: n, kind: 'handover', actors: [{ name: caller?.agentName ?? lead?.agentName ?? 'Lead', sessionId: kept(caller?.id) }], parts: [words(at === 0 ? 'handed it to ' : 'handed it back to '), name(who), ...(reviewers.length ? [words(', with '), ...names(reviewers), words(' to review it')] : [])], detail: { text: task.spec } });
      }
      const go = builder(task);
      if (go && go.endedAt !== null && (go.state === 'succeeded' || go.state === 'failed')) {
        const changed = changedBy(fileChanges, run.id, task.id);
        const added = changed.reduce((sum, file) => sum + file.added, 0);
        const removed = changed.reduce((sum, file) => sum + file.removed, 0);
        const summary = (task.result as { summary?: unknown } | null)?.summary;
        const failed = go.state === 'failed';
        add({
          at: go.endedAt,
          step: 'Build',
          try: n,
          kind: failed ? 'failed' : 'built',
          actors: [{ name: go.agentName, sessionId: kept(go.sessionId) }],
          parts: [words(failed ? 'could not build it' : fixing === 'review' ? 'fixed what the reviews asked for' : fixing === 'tests' ? 'fixed the failing tests' : 'built it'), ...(changed.length ? [words(` · ${files(changed.length)} `), { added, removed }] : [])],
          detail: changed.length ? { files: changed } : failed && typeof summary === 'string' ? { text: summary } : null,
          links: { runId: run.id },
        });
      }
    }
    // Each round of review: handed over once, and what its reviewers ruled, one entry for each verdict
    const reviewTasks = tasks.filter((task) => task.role === 'review' && !task.title.startsWith('Sign off'));
    const roundOf = (task: Task) => Number(/\(round (\d+)\)$/.exec(task.title)?.[1] ?? 1);
    for (const round of [...new Set(reviewTasks.map(roundOf))]) {
      const asked = reviewTasks.filter((task) => roundOf(task) === round);
      const at = asked[0].createdAt;
      const agents = [...new Set(asked.map((task) => store.listDispatches(task.id).at(-1)?.agentName).filter((agent): agent is string => !!agent))];
      add({ at, step: 'Code Review', try: tryOf(at), kind: 'handover', actors: [RELAY], parts: [words('handed the review to '), ...names(agents.length ? agents : ['its reviewers']), words(` · round ${round}`)], detail: { text: asked[0].spec } });
    }
    const reviews = store.listReviews(run.id).filter((review) => review.shard !== 'spec');
    for (const round of [...new Set(reviews.map((review) => review.round))]) {
      for (const verdict of ['changes_needed', 'failed', 'approved'] as const) {
        const ruled = reviews.filter((review) => review.round === round && review.verdict === verdict);
        if (!ruled.length) {
          continue;
        }
        const at = Math.max(...ruled.map((review) => review.createdAt));
        const actors = [...new Map(ruled.map((review) => [review.reviewerAgent, { name: review.reviewerAgent, sessionId: kept(review.dispatchId ? store.getDispatch(review.dispatchId)?.sessionId : null) }])).values()];
        const said = ruled.filter((review) => review.said?.trim()).map((review) => ({ agent: review.reviewerAgent, text: review.said as string }));
        add({ at, step: 'Code Review', try: tryOf(at), kind: verdict === 'approved' ? 'approved' : verdict === 'failed' ? 'failed' : 'asked', actors, parts: [words(`${verdict === 'approved' ? 'approved' : verdict === 'failed' ? 'could not review it' : 'asked for changes'} · round ${round}`)], detail: said.length ? { said } : null });
      }
    }
    // Relay's test runs: in a try, or, once the build was approved, on the work as it is being added
    const approvedAt = loops.filter((loop) => loop.state === 'approved').map((loop) => loop.endedAt ?? loop.createdAt).at(-1) ?? Infinity;
    for (const check of store.listChecks(run.id).filter((one) => one.state !== 'running')) {
      const at = check.endedAt ?? check.startedAt;
      const passed = check.state === 'passed';
      const count = passed ? check.passCount : check.failCount;
      add({
        at,
        step: check.startedAt >= approvedAt ? 'Merging' : 'Test',
        try: tryOf(at),
        kind: passed ? 'passed' : 'failed',
        actors: [RELAY],
        parts: [words(check.state === 'not_started' ? 'could not run ' : 'ran '), { code: check.command }, words(check.state === 'not_started' ? '' : passed ? (count !== null ? ` · ${count} passed` : ' · passed') : count !== null ? ` · ${count} failed` : ' · failed')],
        detail: !passed && check.tail ? { text: `\`\`\`\n${check.tail.slice(-1500)}\n\`\`\`` } : null,
      });
    }
    // What the slice's record says happened to it in this job: put up for the owner, their word, added, failed…
    let changedPaths: number | undefined;
    for (const event of events.filter((one) => one.runId === run.id)) {
      const at = event.at;
      if (event.kind === 'state' && event.state === 'awaiting') {
        const revision = revisions.find((one) => one.at >= at - 1000);
        add({ at, step: 'Your Review', try: tryOf(at), kind: 'yours', actors: [RELAY], parts: [words(`put R${revision?.n ?? 1} up for your review${revision?.total ? ` · ${revision.met} of ${revision.total} checks met` : ''}`), ...(revision?.commit ? [words(' · '), { commit: revision.commit.slice(0, 7) }] : [])] });
      } else if (event.kind === 'review') {
        const approved = /^you approved the outcome of (R\d+)/.exec(event.text);
        const changes = /^you asked for changes to (R\d+): ([\s\S]*)$/.exec(event.text);
        if (approved) {
          add({ at, step: 'Your Review', try: tryOf(at), kind: 'youapproved', actors: [YOU], parts: [words(`approved ${approved[1]}`)] });
        } else if (changes) {
          add({ at, step: 'Your Review', try: tryOf(at), kind: 'youchanges', actors: [YOU], parts: [words(`asked for changes to ${changes[1]}`)], detail: { text: changes[2] } });
        }
      } else if (event.kind === 'state' && event.state === 'done') {
        changedPaths ??= new Set(fileChanges.ofRun(run.id).map((row) => row.path)).size;
        const commit = record.runId === run.id ? record.mergeCommit : /as ([0-9a-f]{7,})$/.exec(event.text)?.[1];
        add({ at, step: 'Merging', try: tryOf(at), kind: 'added', actors: [RELAY], parts: commit ? [words('added it to the project as '), { commit: commit.slice(0, 7) }, ...(changedPaths ? [words(` · ${files(changedPaths)}`)] : [])] : [words(event.text || 'marked it done')], links: commit ? { commit } : {} });
      } else if (event.kind === 'state' && (event.state === 'failed' || event.state === 'stopped')) {
        const by = event.actor && event.actor !== 'relay' ? (event.actor === 'owner' ? YOU : { name: event.actor, sessionId: null }) : event.state === 'stopped' ? YOU : RELAY;
        add({ at, step: 'Failed', try: tryOf(at), kind: event.state === 'failed' ? 'failed' : 'note', actors: [by], parts: [words(event.state === 'stopped' ? 'stopped its build; its work is kept' : `${by === RELAY ? 'stopped it' : 'marked it not done'}${event.text ? `: ${event.text}` : ''}`)] });
      } else if (event.kind === 'state' && event.state === 'building' && (event.text === 'built again' || event.text.startsWith('a follow-up'))) {
        add({ at, step: 'Build', try: tryOf(at), kind: 'note', actors: [RELAY], parts: [words(`started it ${event.text.startsWith('a follow-up') ? `again, ${event.text}` : 'again'}`)] });
      } else if (event.kind === 'clash' || event.kind === 'retry' || event.kind === 'asked') {
        const agent = event.kind === 'asked' ? /^(\w+), in the chat\b/.exec(event.text)?.[1] : undefined;
        add({ at, step: 'Merging', try: tryOf(at), kind: 'note', actors: [event.kind === 'retry' ? YOU : agent ? { name: agent, sessionId: null } : RELAY], parts: [words(agent ? lowerFirst(event.text.slice(agent.length + 2)) : event.kind === 'retry' ? 'tried merging it again' : lowerFirst(event.text))] });
      }
    }
    // Every step: what each agent of the job read and ran, from its chat while that is kept
    const goes: { agent: string; sessionId: string; from: number; to: number }[] = [
      ...(lead && !journal.isInternal(lead.id) ? [{ agent: lead.agentName, sessionId: lead.id, from: run.createdAt, to: run.endedAt ?? Infinity }] : []),
      ...store
        .listRunDispatches(run.id)
        .filter((go): go is Dispatch & { sessionId: string } => !!kept(go.sessionId))
        .map((go) => ({ agent: go.agentName, sessionId: go.sessionId, from: go.createdAt, to: go.endedAt ?? Infinity })),
    ];
    const seen = new Set<string>();
    for (const go of goes) {
      const session = journal.getSession(go.sessionId) as Session;
      for (const turn of journal.listTurns(go.sessionId).filter((one) => (one.startedAt ?? one.createdAt) >= go.from && (one.startedAt ?? one.createdAt) <= go.to)) {
        for (const item of journal.listTurnItems(turn.id).filter((one) => one.kind === 'tool_call' && !one.hidden && EVERY.has(String(one.payload.toolKind ?? '')))) {
          if (seen.has(`${go.sessionId}\0${item.itemId}`)) {
            continue;
          }
          seen.add(`${go.sessionId}\0${item.itemId}`);
          const step = everyStep(item, session.cwd);
          add({ at: item.createdAt, step: '', kind: 'step', actors: [{ name: go.agent, sessionId: go.sessionId }], parts: step.parts, links: step.path ? { path: step.path } : {} });
        }
      }
    }
  }
  // What an agent showed for one of the slice's checks: a step behind its build
  for (const shown of sliceRecords.evidence(project, specPath).filter((one) => one.kind === 'shown')) {
    add({ at: shown.at, step: '', kind: 'step', actors: [{ name: shown.by || 'An agent', sessionId: null }], parts: [words(`recorded evidence${shown.result === 'failed' ? ' that a check is not met' : ''}: ${firstLine(shown.text)}`)] });
  }
  const sorted = out.sort((a, b) => a.at - b.at || a.order - b.order);
  // A step is placed under the entry it led to (the next one), or the last one when nothing came after it
  let next: ActivityEntry | undefined;
  for (let at = sorted.length - 1; at >= 0; at--) {
    if (sorted[at].kind !== 'step') {
      next = sorted[at];
    } else if (next) {
      sorted[at].step = next.step;
      sorted[at].try = next.try;
    }
  }
  let last: ActivityEntry | undefined;
  for (const entry of sorted) {
    if (entry.kind !== 'step') {
      last = entry;
    } else if (!entry.step) {
      entry.step = last?.step ?? 'Build';
      entry.try = last?.try ?? 1;
    }
  }
  // (a failure is said under the step it happened in)
  for (const [at, entry] of sorted.entries()) {
    if (entry.step === 'Failed') {
      const before = sorted.slice(0, at).reverse().find((one) => one.kind !== 'step' && one.step !== 'Failed');
      entry.step = before?.step ?? 'Build';
      entry.try = before?.try ?? entry.try;
    }
  }
  return sorted.map(({ order: _order, ...entry }) => entry);
}

/** A task's files, each once: its lines over the task's turns, and its reason (null: none given). */
function changedBy(fileChanges: FileChanges, runId: string, taskId: string): { path: string; added: number; removed: number; why: string | null }[] {
  const byPath = new Map<string, { path: string; added: number; removed: number; why: string | null }>();
  for (const row of fileChanges.ofRun(runId).filter((one) => one.taskId === taskId)) {
    const file = byPath.get(row.path) ?? { path: row.path, added: 0, removed: 0, why: null };
    file.added += row.added;
    file.removed += row.removed;
    file.why = row.why ?? file.why;
    byPath.set(row.path, file);
  }
  return [...byPath.values()];
}

/** One step behind an entry, in a few words: a file read, or a command run. */
function everyStep(item: Item, cwd: string | null): { parts: ActivityPart[]; path?: string } {
  const base = (cwd ?? '').replace(/\/+$/, '');
  const inside = (file: string) => (base && file.startsWith(`${base}/`) ? file.slice(base.length + 1) : file);
  const located = Array.isArray(item.payload.locations) ? (item.payload.locations as { path?: unknown }[]).find((one) => typeof one.path === 'string')?.path : undefined;
  const raw = (item.payload.rawInput ?? {}) as { command?: unknown };
  if (item.payload.toolKind === 'execute' && typeof raw.command === 'string' && raw.command.trim()) {
    return { parts: [words('ran '), { code: firstLine(raw.command) }] };
  }
  if (typeof located === 'string' && item.payload.toolKind !== 'execute') {
    return { parts: [words('read '), { code: inside(located) }], path: inside(located) };
  }
  return { parts: [words(lowerFirst(inside(stepTitle(item)).replace(new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`, 'g'), '')))] };
}

/**
 * What a slice's agent at work is doing this minute: "<Agent>: <its latest step>", the one rule for the live line on
 * Home's Working rows and on the Board's cards (stage 3 decision 3). The agent is the one given a task in the job
 * that is in the middle of a reply (else the agent in charge, when it is); its step is the latest tool it used in
 * that reply, as its chat words it, or what the chat says it is doing when it has used none yet. Null when no
 * agent of the job is replying.
 */
export function liveStep(deps: Pick<ActivityDeps, 'store' | 'journal'>, runId: string): string | null {
  const { store, journal } = deps;
  const run = store.getRun(runId);
  if (!run) {
    return null;
  }
  const candidates = [
    ...store
      .listRunDispatches(runId)
      .filter((go) => isWorking(go) && !!go.sessionId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((go) => go.sessionId as string),
    run.coordinatorSessionId,
  ];
  for (const id of candidates) {
    const session = journal.getSession(id);
    const turn = journal.runningTurn(id);
    if (!session || !turn) {
      continue;
    }
    const items = journal.listTurnItems(turn.id);
    const tool = items.filter((item) => item.kind === 'tool_call' && !item.hidden).at(-1);
    const base = (session.cwd ?? '').replace(/\/+$/, '');
    const said = tool ? firstLine(stepTitle(tool)).split(`${base}/`).join('') : doingOf(session, [turn], items).activity;
    return `${session.agentName}: ${said.length > 80 ? `${said.slice(0, 79)}…` : said}`;
  }
  return null;
}

/** Every recorded change to a file of a project, newest first: which slice and job, the agent, the try, its lines and why. */
export function fileHistory(deps: Pick<ActivityDeps, 'fileChanges' | 'store'> & { specOf(sliceId: string): string | undefined }, project: string, file: string): FileHistoryRow[] {
  return deps.fileChanges.ofPath(project, file).map((row) => ({
    specPath: row.sliceId ? (deps.specOf(row.sliceId) ?? null) : null,
    runId: row.runId,
    agent: row.agent,
    try: deps.fileChanges.tryOf(row.runId, row.at),
    added: row.added,
    removed: row.removed,
    why: row.why,
    at: row.at,
  }));
}
