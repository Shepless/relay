import { useEffect, useState, type ReactNode, useRef } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { Dashboard, LoopStory, NeedsYou, Work, WorkNode } from '../../../src/shared/contracts/dashboard';
import type { Session } from '../../../src/shared/contracts/journal';
import type { UsageRow } from '../../../src/shared/contracts/usage';
import type { Worktree } from '../../../src/shared/contracts/worktrees';
import { useLive } from '../board/BoardView';
import type { Bridge } from '../bridge';
import { changeCounts } from '../chat/model';
import { TeamTab } from '../team/TeamTab';
import { KnowledgeTab } from './Knowledge';
import { PlanNext, PlanTab, RecentlyCompleted, completedWork, usePlan } from './Plan';
import { HealthCard, useHealth } from './Health';
import { SetupCard, setupShown, useSetup } from './Setup';
import { SubscriptionsTab, tightest } from './Subscriptions';
import { chatTitle } from '../../../src/shared/title';
import { AgentNode, Icon, RelayMark, STATE, TitleEdit, activeUnder, elapsed, grouped, useNow, type NodeActions } from '../ui';

type Tab = 'dashboard' | 'plan' | 'changes' | 'team' | 'knowledge' | 'history' | 'subs';
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'dashboard', label: 'Dashboard', icon: 'pulse' },
  { id: 'plan', label: 'Plan', icon: 'milestone' },
  { id: 'changes', label: 'Changes', icon: 'diff' },
  { id: 'team', label: 'Team', icon: 'organization' },
  { id: 'knowledge', label: 'Knowledge', icon: 'book' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'subs', label: 'Subscriptions', icon: 'credit-card' },
];

/** The Relay Cockpit: one view in the right-hand side bar with a tab strip. Every tab is a query on the store. */
export function Cockpit({ bridge }: { bridge: Bridge; popped?: boolean }) {
  const [tab, setTab] = useState<Tab>('dashboard');
  const dashboard = useLive(bridge, async () => {
    const answer = await bridge.request('dashboard.get', {});
    return answer.ok ? answer.value : undefined;
  }, 400);
  // What agents have suggested for the project's knowledge, waiting for a yes or no
  const proposals =
    useLive(
      bridge,
      async () => {
        const answer = await bridge.request('proposals.list', {});
        return answer.ok ? answer.value : undefined;
      },
      1500,
    ) ?? [];
  const pending = usePending(bridge, dashboard);
  // (one copy of the plan for the Plan tab and the Dashboard's news of it)
  const planState = usePlan(bridge);
  // What is left to set up in this project: asked for by its command, it brings the Dashboard forward
  const setup = useSetup(bridge);
  // What Relay noticed about itself
  const health = useHealth(bridge);
  useEffect(() => {
    if (setup.setup?.open) {
      setTab('dashboard');
    }
  }, [setup.setup?.openedAt]);
  const badge: Partial<Record<Tab, number>> = { dashboard: dashboard?.needsYou.length ?? 0, knowledge: proposals.length, changes: pendingCount(pending.chats) + pendingCount(pending.copies) };
  return (
    <div className="cockpit">
      <header className="ck-header">
        <div className="ck-tabs" role="tablist">
          {TABS.filter((entry) => entry.id !== 'changes' || showsChanges(pending, tab === 'changes')).map((entry) => (
            <button type="button" key={entry.id} role="tab" aria-selected={tab === entry.id} className={`ck-tab${tab === entry.id ? ' active' : ''}`} title={entry.id === 'changes' && badge.changes ? `${badge.changes} changed file${badge.changes === 1 ? '' : 's'} to keep or undo` : entry.label} onClick={() => setTab(entry.id)}>
              <Icon name={entry.icon} />
              <span>{entry.label}</span>
              {badge[entry.id] ? <span className="ck-badge">{badge[entry.id]}</span> : null}
            </button>
          ))}
        </div>
        <div className="ck-actions">
          <button type="button" className="icon-btn" title="New chat" onClick={() => void bridge.host('host.newChat', {})}>
            <Icon name="add" />
          </button>
          <button type="button" className="icon-btn" title="Settings" onClick={() => void bridge.host('host.openSettings', {})}>
            <Icon name="gear" />
          </button>
        </div>
      </header>
      <div className="ck-body" role="tabpanel">
        {tab === 'dashboard' ? dashboard ? <DashboardTab bridge={bridge} dashboard={dashboard} plan={planState} onPlan={() => setTab('plan')} setup={
              <>
                {health.report ? <HealthCard report={health.report} now={Date.now()} onCopy={health.copy} onClear={health.clear} /> : null}
                {setupShown(setup.setup) && setup.setup ? <SetupCard setup={setup.setup} problem={setup.problem} onFix={setup.fix} onHide={setup.hide} onTeam={() => setTab('team')} /> : null}
              </>
            } /> : <p className="empty">Loading…</p> : null}
        {tab === 'changes' ? <ChangesTab bridge={bridge} pending={pending} /> : null}
        {tab === 'team' ? <TeamTab bridge={bridge} dashboard={dashboard} /> : null}
        {tab === 'knowledge' ? <KnowledgeTab bridge={bridge} proposals={proposals} /> : null}
        {tab === 'plan' ? <PlanTab state={planState} /> : null}
        {tab === 'history' ? <HistoryTab bridge={bridge} /> : null}
        {tab === 'subs' ? <SubscriptionsTab bridge={bridge} /> : null}
      </div>
      {tab === 'dashboard' && dashboard ? <UsageFooter usage={dashboard.usage} onOpen={() => setTab('subs')} /> : null}
    </div>
  );
}

const NEEDS_ICON: Record<NeedsYou['kind'], string> = { answer: 'bell-dot', decision: 'question', cut_off: 'debug-disconnect', failed: 'error' };
const NEEDS_LEAD: Record<NeedsYou['kind'], string> = { answer: 'needs your answer', decision: 'needs your decision', cut_off: 'was cut off', failed: 'has a problem' };

/** One thing only the user can deal with, with the one action that deals with it. */
export function NeedsYouRow({ need, onAnswer, onDecide, onContinue, onOpen }: { need: NeedsYou; onAnswer(optionId: string): void; onDecide(option: string): void; onContinue(): void; onOpen(): void }) {
  return (
    <div className="dz-row urgent">
      <Icon name={NEEDS_ICON[need.kind]} />
      <span className="dz-text" title={need.text}>
        <b>{need.agent}</b> {NEEDS_LEAD[need.kind]}: {need.text}
      </span>
      {need.kind === 'answer' || need.kind === 'decision'
        ? need.options.slice(0, 3).map((option) => (
            <button type="button" key={option.id} className="btn sm" onClick={() => (need.kind === 'answer' ? onAnswer(option.id) : onDecide(option.id))}>
              {option.label}
            </button>
          ))
        : null}
      {need.kind === 'cut_off' || need.kind === 'failed' ? (
        <button type="button" className="btn sm primary" onClick={onContinue}>
          Continue
        </button>
      ) : null}
      <button type="button" className="icon-btn" title="Open the chat" onClick={onOpen}>
        <Icon name="comment" />
      </button>
    </div>
  );
}

/** How a step stands, as a colour and a few plain words: green went well, amber needed changes or needs you, red is a problem. */
export function stepStatus(part: { story: LoopStory | undefined; nodes: WorkNode[] }): { tone: 'done' | 'waiting' | 'failed' | 'working' | 'idle'; word: string; icon: string } {
  const { story } = part;
  if (story) {
    if (story.state === 'running') {
      return { tone: 'working', word: story.tries > 1 ? `Working, try ${story.tries} of ${story.maxTries}` : 'Working', icon: 'loading' };
    }
    if (story.state === 'approved') {
      return story.endedReason === 'not_reviewed'
        ? { tone: 'done', word: 'Built and tested', icon: 'pass-filled' }
        : story.tries > 1
          ? { tone: 'waiting', word: `Approved after ${story.tries} tries`, icon: 'pass-filled' }
          : { tone: 'done', word: 'Approved first time', icon: 'pass-filled' };
    }
    return story.state === 'stopped' ? { tone: 'idle', word: 'Stopped', icon: 'circle-slash' } : { tone: 'failed', word: story.state === 'changes_needed' ? 'Changes still needed' : story.state === 'interrupted' ? 'Cut off' : 'Did not finish', icon: 'error' };
  }
  const node = part.nodes[0];
  switch (node.state) {
    case 'working':
    case 'starting':
      return { tone: 'working', word: 'Working', icon: 'loading' };
    case 'waiting':
      return { tone: 'waiting', word: 'Needs you', icon: 'bell-dot' };
    case 'done':
      return node.verdict === 'changes_needed' ? { tone: 'waiting', word: 'Asked for changes', icon: 'request-changes' } : { tone: 'done', word: node.verdict === 'approved' ? 'Approved' : 'Done', icon: 'pass-filled' };
    case 'failed':
    case 'unknown':
      return { tone: 'failed', word: 'Problem', icon: 'error' };
    case 'cut_off':
      return { tone: 'failed', word: 'Cut off', icon: 'debug-disconnect' };
    case 'stopped':
      return { tone: 'idle', word: 'Stopped', icon: 'circle-slash' };
    default:
      return { tone: 'idle', word: 'Not started', icon: 'circle-large-outline' };
  }
}

/** The steps of a piece of work, in the order they were started: each helper's task is one step, and each build, check and review is one step. */
export function stepsOf(work: Work): { story: LoopStory | undefined; nodes: WorkNode[] }[] {
  return grouped(work.root.children, work.loops).flatMap((part) => (part.story ? [part] : part.nodes.map((node) => ({ story: undefined, nodes: [node] }))));
}

/** One step as a single line: its number, colour, who and what, how it came out, and how long it took. Opened, the detail. */
function Step({ part, index, lead, now, actions }: { part: { story: LoopStory | undefined; nodes: WorkNode[] }; index: number; lead: string; now: number; actions: NodeActions }) {
  const status = stepStatus(part);
  const { story } = part;
  const node = part.nodes[0] as WorkNode | undefined;
  const began = story ? story.startedAt : (node?.startedAt ?? null);
  const ended = story ? story.endedAt : (node?.endedAt ?? null);
  const live = status.tone === 'working';
  const doing = live ? (story ? (part.nodes.find((entry) => entry.state === 'working' || entry.state === 'starting') ?? node) : node) : undefined;
  return (
    <details className={`step tone-${status.tone}`} open={false}>
      <summary>
        <span className="step-no">{index + 1}</span>
        <span className="step-mark">{live ? <RelayMark /> : <Icon name={status.icon} />}</span>
        <span className="step-what">
          <b>{story ? 'Build, check and review' : node?.agent}</b>
          <span className="step-title">{story ? story.title : (node?.headline ?? '')}</span>
        </span>
        <span className={`pill tone-${status.tone}`}>{status.word}</span>
        {began !== null ? <span className="node-time" title={ended ? 'How long this step took' : 'How long this step has been going'}>{elapsed(began, ended ?? now)}</span> : null}
        {/* (inside the summary: a closed step still says what is happening in it) */}
        {doing ? (
          <span className="step-now">
            {doing.agent}: {doing.activity}
          </span>
        ) : null}
      </summary>
      <div className="step-detail">
        {story ? (
          <>
            {story.lines.map((line) => (
              <div key={line.attempt} className="loop-line">
                <span className="node-round">Try {line.attempt}</span>
                <span>{line.text}</span>
              </div>
            ))}
            {part.nodes.map((entry) => (
              <AgentNode key={entry.sessionId} node={entry} from={lead} now={now} actions={actions} />
            ))}
          </>
        ) : node ? (
          <AgentNode node={node} from={lead} now={now} actions={actions} open />
        ) : null}
      </div>
    </details>
  );
}

/**
 * One piece of work, told so anyone can follow it: what was asked, what is happening right now in
 * one sentence, how long it has taken, then its steps in order, one line each, with a colour.
 */
/** What the user can do with a chat that is waiting on them: answer what it asks, reply, or say it is done. */
export interface TurnActions {
  needs: NeedsYou[];
  onAnswer(need: NeedsYou, optionId: string): void;
  onDecide(need: NeedsYou, option: string): void;
  onContinue(need: NeedsYou): void;
  onDone(): void;
}

export function WorkCard({ work, now, actions, onOpenJob, turn }: { work: Work; now: number; actions: NodeActions; onOpenJob(runId: string): void; turn?: TurnActions }) {
  const steps = stepsOf(work);
  const lead = work.root;
  const waitingOn = activeUnder(lead);
  const needsYou = lead.state === 'waiting' || steps.some((part) => stepStatus(part).word === 'Needs you');
  const sentence = needsYou
    ? `${lead.state === 'waiting' ? lead.agent : 'An agent'} needs you. ${lead.state === 'waiting' ? lead.activity.replace(/^Waiting for you: /, '') : ''}`
    : lead.state === 'working' || lead.state === 'starting'
      ? `${lead.agent} is working: ${lead.activity}`
      : waitingOn.length
        ? `${waitingOn.join(' and ')} ${waitingOn.length === 1 ? 'is' : 'are'} working. ${lead.agent} carries on when ${waitingOn.length === 1 ? 'it reports' : 'they report'} back.`
        : lead.state === 'failed' || lead.state === 'cut_off'
          ? `${lead.agent} stopped with a problem.`
          : work.active
            ? `${lead.agent} is getting ready.`
            : `Finished. ${lead.agent} is waiting for your next message.`;
  const yours = work.stage === 'your_turn';
  // A chat that is waiting on the user says why in its own line; a working one says what is happening
  const tone = yours ? (work.asks ? 'waiting' : 'idle') : needsYou ? 'waiting' : lead.state === 'failed' || lead.state === 'cut_off' ? 'failed' : work.active ? 'working' : 'done';
  return (
    <div className={`work${work.active ? '' : ' finished'}`}>
      <div className="work-head">
        <Icon name="comment" />
        <button type="button" className="work-title" title="Open the chat" onClick={() => actions.openChat(work.sessionId)}>
          {work.title}
        </button>
        <span className="spacer" />
        <span className="work-total" title={work.endedAt ? 'How long it took, start to finish' : 'How long it has been going'}>
          <Icon name="clock" /> {elapsed(work.startedAt, work.endedAt ?? now)}
        </span>
        {work.runId ? (
          <button type="button" className="icon-btn" title="Open the job: every task, test and review" onClick={() => onOpenJob(work.runId as string)}>
            <Icon name="screen-full" />
          </button>
        ) : null}
      </div>
      <div className={`work-now tone-${tone}`}>
        {tone === 'working' ? <RelayMark /> : <Icon name={tone === 'waiting' ? 'bell-dot' : tone === 'failed' ? 'error' : tone === 'idle' ? 'comment-discussion' : 'pass-filled'} />}
        <span>{yours ? work.why : sentence}</span>
      </div>
      {turn ? (
        <>
          {turn.needs.map((need, index) => (
            <NeedsYouRow key={`${need.sessionId}:${need.questionId ?? need.gateId ?? index}`} need={need} onAnswer={(optionId) => turn.onAnswer(need, optionId)} onDecide={(option) => turn.onDecide(need, option)} onContinue={() => turn.onContinue(need)} onOpen={() => actions.openChat(need.sessionId)} />
          ))}
          <div className="turn-actions">
            <button type="button" className="btn sm primary" onClick={() => actions.openChat(work.sessionId)}>
              <Icon name="reply" /> Reply
            </button>
            <button type="button" className="btn sm" title="Nothing more to do here. It leaves the Dashboard and stays in History; a message to it opens it again." onClick={turn.onDone}>
              <Icon name="check" /> Mark as done
            </button>
          </div>
        </>
      ) : null}
      {steps.length ? (
        <div className="steps-of-work">
          {steps.map((part, index) => (
            <Step key={part.story?.loopId ?? part.nodes[0].sessionId + (part.nodes[0].dispatchId ?? '')} part={part} index={index} lead={lead.agent} now={now} actions={actions} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function DashboardTab({ bridge, dashboard, plan, onPlan, setup }: { bridge: Bridge; dashboard: Dashboard; plan?: ReturnType<typeof usePlan>; onPlan?(): void; setup?: ReactNode }) {
  // A build that needs the spec agreed first asks on the Plan tab, where the question is shown. Only
  // at the moment it starts asking: the user can come back here while it waits.
  const asked = useRef(!!plan?.asking);
  useEffect(() => {
    if (plan?.asking && !asked.current) {
      onPlan?.();
    }
    asked.current = !!plan?.asking;
  }, [plan?.asking]);
  const now = useNow(dashboard.now.length > 0);
  // ("6 min ago" in Recently completed stays true while nothing runs: a slower clock)
  const minute = useNow(true, 60_000);
  const actions: NodeActions = {
    openChat: (sessionId) => void bridge.host('host.openChat', { sessionId }),
    stop: (sessionId) => void bridge.request('session.stop', { sessionId }),
    openLink: (href) => void bridge.host('host.openExternal', { url: href }),
  };
  const openJob = (runId: string) => void bridge.host('host.openRun', { runId });
  return (
    <>
      {setup}
      {dashboard.yourTurn.length ? (
        <section className="dz" aria-label="Your turn">
          <div className="dz-head">
            <h2>
              Your turn <span className="count">{dashboard.yourTurn.length}</span>
            </h2>
          </div>
          {dashboard.yourTurn.map((work) => (
            <WorkCard
              key={work.sessionId}
              work={work}
              now={now}
              actions={actions}
              onOpenJob={openJob}
              turn={{
                needs: dashboard.needsYou.filter((need) => need.chatId === work.sessionId),
                onAnswer: (need, optionId) => void bridge.request('session.answer', { sessionId: need.sessionId, questionId: need.questionId as string, answer: { optionId } }),
                onDecide: (need, option) => void bridge.request('gate.resolve', { gateId: need.gateId as string, resolution: option }),
                onContinue: (need) => void bridge.request('session.resume', { sessionId: need.sessionId }),
                onDone: () => void bridge.request('session.setDone', { sessionId: work.sessionId, done: true }),
              }}
            />
          ))}
        </section>
      ) : null}

      <section className="dz" aria-label="In progress">
        <div className="dz-head">
          <h2>
            In progress <span className="count">{dashboard.now.length || ''}</span>
          </h2>
        </div>
        {dashboard.now.length ? (
          dashboard.now.map((work) => <WorkCard key={work.sessionId} work={work} now={now} actions={actions} onOpenJob={openJob} />)
        ) : (
          <div className="dz-quiet">
            <Icon name="pass" />
            <span>{dashboard.yourTurn.length ? 'Nothing is running. The chats above are waiting on you.' : 'All quiet. Nothing is running.'}</span>
            <button type="button" className="btn sm primary" onClick={() => void bridge.host('host.newChat', {})}>
              <Icon name="add" /> New chat
            </button>
          </div>
        )}
      </section>
      {plan?.plan ? <PlanNext plan={plan.plan} actions={plan.actions} note={plan.note} told={plan.told} /> : null}
      <RecentlyCompleted items={completedWork(plan?.plan?.recent ?? [], dashboard.recent)} now={Math.max(now, minute)} actions={{ open: (file) => plan?.actions.open(file), openChat: actions.openChat }} />
    </>
  );
}

const RUNS_ON: Record<string, string> = { claude: 'Claude Code', antigravity: 'Antigravity', codex: 'Codex', generic: 'Other' };

interface Pending {
  chats: { work: Work; files: FileChange[] }[];
  copies: { worktree: Worktree; files: FileChange[] }[];
  /** Reads the lists again, after something was kept or undone. */
  refresh(): void;
}

/**
 * Whether the Changes tab is shown: only while something waits there (a chat's changes to keep or undo,
 * or a build whose work could not be added), and while the user is on it, so it does not vanish under them.
 */
export const showsChanges = (pending: { chats: { files: unknown[] }[]; copies: { files: unknown[] }[] }, onIt: boolean): boolean => onIt || pendingCount(pending.chats) > 0 || pending.copies.some((copy) => copy.files.length > 0);

/** How many changed files wait for a keep or an undo: what the Changes tab's badge counts. */
export const pendingCount = (chats: { files: unknown[] }[]): number => chats.reduce((total, chat) => total + chat.files.length, 0);

/**
 * The files agents changed that have not been kept or undone, by chat, and each job's separate
 * copy of the project. Read here, not in the tab, so the tab's badge is right while another tab shows.
 */
function usePending(bridge: Bridge, dashboard: Dashboard | undefined): Pending {
  const works = dashboard ? [...dashboard.now, ...dashboard.yourTurn, ...dashboard.recent] : [];
  const key = works.map((work) => `${work.sessionId}:${work.updatedAt}`).join(',');
  const [chats, setChats] = useState<Pending['chats']>([]);
  const [copies, setCopies] = useState<Pending['copies']>([]);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    void Promise.all(
      works.map(async (work) => {
        const answer = await bridge.request('session.changes', { sessionId: work.sessionId });
        return { work, files: answer.ok ? answer.value.files : [] };
      }),
    ).then((all) => current && setChats(all.filter((entry) => entry.files.length)));
    // A job's copy waits here only when nothing else deals with it: not a slice's (the Plan adds those and says
    // when it cannot), and not one whose job is still at work
    const busy = new Set((dashboard?.now ?? []).map((work) => work.runId).filter(Boolean));
    void Promise.all([bridge.request('worktrees.list', {}), bridge.request('runs.list', {})]).then(async ([answer, runs]) => {
      const slices = new Set(runs.ok ? runs.value.filter((run) => run.specPath).map((run) => run.id) : []);
      const ready = answer.ok ? answer.value.filter((worktree) => worktree.state === 'ready' && !(worktree.runId && (slices.has(worktree.runId) || busy.has(worktree.runId)))) : [];
      const all = await Promise.all(
        ready.map(async (worktree) => {
          const changed = await bridge.request('worktree.changes', { worktreeId: worktree.id });
          return { worktree, files: changed.ok ? changed.value.files : [] };
        }),
      );
      if (current) {
        setCopies(all);
      }
    });
    return () => {
      current = false;
    };
  }, [bridge, key, version]);
  return { chats, copies, refresh: () => setVersion((n) => n + 1) };
}

/** Files agents changed that you have not kept or undone yet, by chat; and each job's separate copy of your project. */
function ChangesTab({ bridge, pending }: { bridge: Bridge; pending: Pending }) {
  const { chats, copies } = pending;
  const [note, setNote] = useState<string | undefined>();
  const done = (answer: { ok: boolean; error?: { issues: string[]; code: string } }, said: string) => {
    // (when it worked the list itself shows it; only a problem needs saying)
    void said;
    setNote(answer.ok ? undefined : answer.error?.issues[0] || answer.error?.code);
    pending.refresh();
  };
  const file = (entry: FileChange, onOpen: () => void, more?: ReactNode) => (
    <div key={entry.path} className="chg-file">
      <button type="button" className="file-ref" title="Open the changes to this file" onClick={onOpen}>
        {entry.path}
      </button>
      <span className="edit-counts">{entry.status === 'modified' ? changeCounts(entry) : `${entry.status === 'added' ? 'new' : 'deleted'} ${changeCounts(entry)}`}</span>
      {more}
    </div>
  );
  return (
    <>
      {note ? (
        <div className="problem" role="status">
          {note}
        </div>
      ) : null}
      {!chats.length && !copies.length ? (
        <div className="empty-card">
          <div className="empty-card-head">
            <Icon name="pass" /> No changes waiting
          </div>
          <span>When an agent changes files, they are listed here until you keep or undo them.</span>
        </div>
      ) : null}
      {copies.map(({ worktree, files }) => (
        <section key={worktree.id} className="work">
          <div className="work-head">
            <Icon name="repo-forked" />
            <span className="work-title">A job's separate copy of your project</span>
          </div>
          <div className="hint">
            Your own files are untouched until you add this job's changes. {files.length} file{files.length === 1 ? '' : 's'} changed.
          </div>
          {files.map((entry) => file(entry, () => void bridge.host('host.openFile', { path: entry.path, cwd: worktree.path })))}
          <div className="node-actions">
            <button type="button" className="btn sm primary" disabled={!files.length} onClick={() => void bridge.request('worktree.merge', { worktreeId: worktree.id, message: 'Add a Relay job\'s changes' }).then((answer) => done(answer, 'Added to your project.'))}>
              Add to my project
            </button>
            <button type="button" className="btn sm danger" onClick={() => void bridge.request('worktree.remove', { worktreeId: worktree.id, discard: true }).then((answer) => done(answer, 'Discarded.'))} title="Throws this job's changes away">
              Discard this job's changes
            </button>
            {worktree.runId ? (
              <button type="button" className="btn sm" onClick={() => void bridge.host('host.openRun', { runId: worktree.runId as string })}>
                Open the job
              </button>
            ) : null}
          </div>
        </section>
      ))}
      {chats.map(({ work, files }) => (
        <section key={work.sessionId} className="work">
          <div className="work-head">
            <Icon name="comment" />
            <button type="button" className="work-title" onClick={() => void bridge.host('host.openChat', { sessionId: work.sessionId })}>
              {work.title}
            </button>
            <span className="spacer" />
            <button type="button" className="btn sm" onClick={() => void bridge.request('session.keep', { sessionId: work.sessionId }).then((answer) => done(answer, 'Kept.'))}>
              Keep all
            </button>
          </div>
          {files.map((entry) =>
            file(
              entry,
              () => void bridge.host('host.openDiff', { sessionId: work.sessionId, path: entry.path }),
              <>
                <button type="button" className="link" onClick={() => void bridge.request('session.keep', { sessionId: work.sessionId, path: entry.path }).then((answer) => done(answer, 'Kept.'))}>
                  Keep
                </button>
                <button type="button" className="link" onClick={() => void bridge.request('session.undo', { sessionId: work.sessionId, path: entry.path }).then((answer) => done(answer, 'Undone.'))}>
                  Undo
                </button>
              </>,
            ),
          )}
        </section>
      ))}
    </>
  );
}

const CHAT_STATE: Record<Session['state'], keyof typeof STATE> = { starting: 'starting', idle: 'idle', working: 'working', needs_user: 'waiting', stopped: 'stopped', failed: 'failed', interrupted: 'cut_off' };

/** One line of the History list. A chat the user started leads with its title, which can be changed here; a helper leads with its agent. */
export function HistoryRow({ session, helper, onOpen, onTitle, onDelete, onReopen, helpers = 0, expanded = false, onToggle }: { session: Session; helper: boolean; onOpen(): void; onTitle(title: string): void; onDelete?(): void; onReopen?(): void; helpers?: number; expanded?: boolean; onToggle?(): void }) {
  const state = STATE[CHAT_STATE[session.state]];
  return (
    <div
      role="button"
      tabIndex={0}
      className={`hist-row${helper ? ' helper' : ''}`}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target === event.currentTarget) {
          onOpen();
        }
      }}
    >
      {!helper && helpers > 0 && onToggle ? (
        <button
          type="button"
          className="icon-btn hist-toggle"
          aria-expanded={expanded}
          title={expanded ? 'Hide the agents that helped' : `Show the ${helpers} agent chat${helpers === 1 ? '' : 's'} that helped`}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        >
          <Icon name={expanded ? 'chevron-down' : 'chevron-right'} />
        </button>
      ) : !helper ? (
        <span className="hist-toggle" />
      ) : null}
      <Icon name={helper ? 'arrow-small-right' : 'comment'} />
      {helper ? <span className="node-agent">{session.agentName}</span> : <TitleEdit title={chatTitle(session)} fallback="Untitled chat" onSave={onTitle} />}
      {!helper && onDelete ? (
        <button
          type="button"
          className="icon-btn row-delete"
          title="Delete this chat"
          aria-label="Delete this chat"
          onClick={(event) => {
            event.stopPropagation();
            onDelete();
          }}
        >
          <Icon name="trash" />
        </button>
      ) : null}
      <span className="spacer" />
      {!helper ? (
        <span className="hist-who" title={helpers > 0 ? `${session.agentName}, with ${helpers} agent chat${helpers === 1 ? '' : 's'} that helped` : session.agentName}>
          {session.agentName}
          {helpers > 0 ? ` +${helpers}` : ''}
        </span>
      ) : null}
      {!helper && session.doneAt ? (
        <>
          <span className="pill tone-done">Done</span>
          {onReopen ? (
            <button
              type="button"
              className="link"
              title="Put this chat back on the Dashboard"
              onClick={(event) => {
                event.stopPropagation();
                onReopen();
              }}
            >
              Reopen
            </button>
          ) : null}
        </>
      ) : (
        <span className={`pill tone-${state.tone}`}>{helper ? (session.state === 'stopped' ? 'Closed' : state.word) : session.state === 'working' || session.state === 'starting' ? 'Working' : session.state === 'needs_user' ? 'Asks you' : session.state === 'failed' || session.state === 'interrupted' ? state.word : 'Open'}</span>
      )}
      <span className="node-time">{new Date(session.updatedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
    </div>
  );
}

/** Every chat in this project, newest first. Helpers are listed under the chat that started them. */
function HistoryTab({ bridge }: { bridge: Bridge }) {
  const [filter, setFilter] = useState('');
  const [note, setNote] = useState<string | undefined>();
  // Each chat is one line; the agents that helped in it are shown when it is opened
  const [shown, setShown] = useState<Set<string>>(new Set());
  const sessions = useLive(bridge, async () => {
    const answer = await bridge.request('sessions.list', {});
    return answer.ok ? answer.value : undefined;
  });
  if (!sessions) {
    return <p className="empty">Loading…</p>;
  }
  const wanted = filter.trim().toLowerCase();
  const helpersOf = (session: Session) => sessions.filter((other) => other.parentSessionId === session.id);
  const tops = sessions
    .filter((session) => !session.parentSessionId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter((session) => !wanted || (chatTitle(session) ?? '').toLowerCase().includes(wanted) || [session, ...helpersOf(session)].some((other) => other.agentName.toLowerCase().includes(wanted)));
  const toggle = (id: string) =>
    setShown((old) => {
      const next = new Set(old);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  const row = (session: Session, helper: boolean) => <HistoryRow key={session.id} session={session} helper={helper} helpers={helper ? 0 : helpersOf(session).length} expanded={shown.has(session.id)} onToggle={() => toggle(session.id)} onOpen={() => void bridge.host('host.openChat', { sessionId: session.id })} onTitle={(title) => void bridge.request('session.setTitle', { sessionId: session.id, title })} onReopen={() => void bridge.request('session.setDone', { sessionId: session.id, done: false })} onDelete={() => void bridge.host('host.deleteChat', { sessionId: session.id }).then((answer) => setNote(answer.ok ? (answer.value.problem ?? undefined) : 'The chat could not be deleted.'))} />;
  return (
    <>
      <div className="top-actions">
        <input className="filter" type="search" placeholder="Filter by title or agent" aria-label="Filter chats by title or agent" value={filter} onChange={(event) => setFilter(event.target.value)} />
      </div>
      {note ? (
        <div className="problem" role="status">
          {note}
        </div>
      ) : null}
      {tops.length ? (
        tops.map((session) => (
          <div key={session.id} className="hist-group">
            {row(session, false)}
            {shown.has(session.id) ? helpersOf(session).map((other) => row(other, true)) : null}
          </div>
        ))
      ) : (
        <div className="empty-card">
          <div className="empty-card-head">
            <Icon name="history" /> No chats yet
          </div>
          <span>Every chat you start is kept here, with the agents that helped in it.</span>
        </div>
      )}
    </>
  );
}

/** The usage strip that stays at the foot of the Dashboard: the limit closest to running out for each AI tool. */
export function UsageFooter({ usage, onOpen }: { usage: UsageRow[]; onOpen(): void }) {
  const chips = [...new Set(usage.map((row) => row.runnerKind))].map((kind) => tightest(usage.filter((row) => row.runnerKind === kind)) as UsageRow);
  return (
    <footer className="ck-footer" aria-label="Usage">
      {chips.length ? (
        chips.map((row) => (
          <button type="button" key={row.runnerKind} className={`q-chip${row.usedPercent >= 90 ? ' hot' : row.usedPercent >= 70 ? ' warm' : ''}`} title={`${RUNS_ON[row.runnerKind] ?? row.runnerKind}: ${row.label}, ${Math.round(row.usedPercent)}% used. Open Subscriptions.`} onClick={onOpen}>
            <span>{RUNS_ON[row.runnerKind] ?? row.runnerKind}</span>
            <span className={`bar${row.usedPercent >= 90 ? ' full' : row.usedPercent >= 70 ? ' high' : ''}`}>
              <i style={{ width: `${Math.min(100, Math.max(0, row.usedPercent))}%` }} />
            </span>
            <b>{Math.round(row.usedPercent)}%</b>
          </button>
        ))
      ) : (
        <button type="button" className="link" onClick={onOpen}>
          Usage has not been read yet
        </button>
      )}
    </footer>
  );
}
