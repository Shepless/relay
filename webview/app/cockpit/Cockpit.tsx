import { useEffect, useState, type ReactNode } from 'react';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { Dashboard, NeedsYou, Work } from '../../../src/shared/contracts/dashboard';
import type { Session } from '../../../src/shared/contracts/journal';
import type { UsageRow } from '../../../src/shared/contracts/usage';
import type { Worktree } from '../../../src/shared/contracts/worktrees';
import { useLive } from '../board/BoardView';
import type { Bridge } from '../bridge';
import { changeCounts } from '../chat/model';
import { TeamTab } from '../team/TeamTab';
import { AgentNode, Icon, LoopCard, STATE, timing, useNow, type NodeActions } from '../ui';

type Tab = 'dashboard' | 'changes' | 'team' | 'history' | 'usage';
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'dashboard', label: 'Dashboard', icon: 'pulse' },
  { id: 'changes', label: 'Changes', icon: 'diff' },
  { id: 'team', label: 'Team', icon: 'organization' },
  { id: 'history', label: 'History', icon: 'history' },
  { id: 'usage', label: 'Usage', icon: 'dashboard' },
];

/** The Relay Cockpit: one view in the right-hand side bar with a tab strip. Every tab is a query on the store. */
export function Cockpit({ bridge, popped }: { bridge: Bridge; popped: boolean }) {
  const [tab, setTab] = useState<Tab>('dashboard');
  const dashboard = useLive(bridge, async () => {
    const answer = await bridge.request('dashboard.get', {});
    return answer.ok ? answer.value : undefined;
  }, 400);
  const badge: Partial<Record<Tab, number>> = { dashboard: dashboard?.needsYou.length ?? 0 };
  return (
    <div className="cockpit">
      <header className="ck-header">
        <div className="ck-tabs" role="tablist">
          {TABS.map((entry) => (
            <button type="button" key={entry.id} role="tab" aria-selected={tab === entry.id} className={`ck-tab${tab === entry.id ? ' active' : ''}`} title={entry.label} onClick={() => setTab(entry.id)}>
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
          {!popped ? (
            <button type="button" className="icon-btn" title="Open the Cockpit in a tab" onClick={() => void bridge.host('host.popOut', {})}>
              <Icon name="link-external" />
            </button>
          ) : null}
          <button type="button" className="icon-btn" title="Settings" onClick={() => void bridge.host('host.openSettings', {})}>
            <Icon name="gear" />
          </button>
        </div>
      </header>
      <div className="ck-body" role="tabpanel">
        {tab === 'dashboard' ? dashboard ? <DashboardTab bridge={bridge} dashboard={dashboard} onUsage={() => setTab('usage')} /> : <p className="empty">Loading…</p> : null}
        {tab === 'changes' ? <ChangesTab bridge={bridge} dashboard={dashboard} /> : null}
        {tab === 'team' ? <TeamTab bridge={bridge} dashboard={dashboard} /> : null}
        {tab === 'history' ? <HistoryTab bridge={bridge} /> : null}
        {tab === 'usage' ? <UsageTab bridge={bridge} /> : null}
      </div>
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

/** One piece of work: the chat in charge, everyone helping under it, and its build, check and review cards. */
export function WorkCard({ work, now, actions, onOpenJob }: { work: Work; now: number; actions: NodeActions; onOpenJob(runId: string): void }) {
  return (
    <div className={`work${work.active ? '' : ' finished'}`}>
      <div className="work-head">
        <Icon name={work.runId ? 'tasklist' : 'comment'} />
        <button type="button" className="work-title" title="Open the chat" onClick={() => actions.openChat(work.sessionId)}>
          {work.title}
        </button>
        <span className="spacer" />
        {work.runId ? (
          <button type="button" className="icon-btn" title="Open the job: every task, test and review" onClick={() => onOpenJob(work.runId as string)}>
            <Icon name="screen-full" />
          </button>
        ) : null}
      </div>
      {work.loops
        .filter((story) => story.state === 'running')
        .map((story) => (
          <LoopCard key={story.loopId} story={story} />
        ))}
      <AgentNode node={work.root} from={undefined} now={now} actions={actions} />
    </div>
  );
}

function DashboardTab({ bridge, dashboard, onUsage }: { bridge: Bridge; dashboard: Dashboard; onUsage(): void }) {
  const [showRecent, setShowRecent] = useState(false);
  const now = useNow(dashboard.now.some((work) => timing(work.root)));
  const actions: NodeActions = {
    openChat: (sessionId) => void bridge.host('host.openChat', { sessionId }),
    stop: (sessionId) => void bridge.request('session.stop', { sessionId }),
    openLink: (href) => void bridge.host('host.openExternal', { url: href }),
  };
  const openJob = (runId: string) => void bridge.host('host.openRun', { runId });
  // The highest limit per AI tool, as one chip each
  const chips = [...new Set(dashboard.usage.map((row) => row.runnerKind))].map((kind) => dashboard.usage.filter((row) => row.runnerKind === kind).sort((a, b) => b.usedPercent - a.usedPercent)[0]);
  return (
    <>
      {dashboard.needsYou.length ? (
        <section className="dz dz-action" aria-label="Needs you">
          <div className="dz-head">
            <h2>
              Needs you <span className="count">{dashboard.needsYou.length}</span>
            </h2>
          </div>
          {dashboard.needsYou.map((need, index) => (
            <NeedsYouRow
              key={`${need.sessionId}:${need.questionId ?? need.gateId ?? index}`}
              need={need}
              onAnswer={(optionId) => void bridge.request('session.answer', { sessionId: need.sessionId, questionId: need.questionId as string, answer: { optionId } })}
              onDecide={(option) => void bridge.request('gate.resolve', { gateId: need.gateId as string, resolution: option })}
              onContinue={() => void bridge.request('session.resume', { sessionId: need.sessionId })}
              onOpen={() => actions.openChat(need.sessionId)}
            />
          ))}
        </section>
      ) : null}

      <section className="dz" aria-label="Happening now">
        <div className="dz-head">
          <h2>
            Happening now <span className="count">{dashboard.now.length || ''}</span>
          </h2>
        </div>
        {dashboard.now.length ? (
          dashboard.now.map((work) => <WorkCard key={work.sessionId} work={work} now={now} actions={actions} onOpenJob={openJob} />)
        ) : (
          <div className="dz-quiet">
            <Icon name="pass" />
            <span>All quiet. Nothing is running.</span>
            <button type="button" className="btn sm primary" onClick={() => void bridge.host('host.newChat', {})}>
              <Icon name="add" /> New chat
            </button>
          </div>
        )}
        {dashboard.recent.length ? (
          <>
            <button type="button" className="link dz-recent" aria-expanded={showRecent} onClick={() => setShowRecent(!showRecent)}>
              {showRecent ? 'Hide' : 'Show'} recent ({dashboard.recent.length})
            </button>
            {showRecent ? dashboard.recent.map((work) => <WorkCard key={work.sessionId} work={work} now={now} actions={actions} onOpenJob={openJob} />) : null}
          </>
        ) : null}
      </section>

      {chips.length ? (
        <section className="dz dz-team" aria-label="Usage">
          <div className="dz-strip">
            {chips.map((row) => (
              <button type="button" key={row.runnerKind} className={`q-chip${row.usedPercent >= 90 ? ' hot' : row.usedPercent >= 70 ? ' warm' : ''}`} title={`${RUNS_ON[row.runnerKind] ?? row.runnerKind}: ${row.label}`} onClick={onUsage}>
                <Icon name="dashboard" />
                <span>{RUNS_ON[row.runnerKind] ?? row.runnerKind}</span>
                <b>{Math.round(row.usedPercent)}%</b>
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}

const RUNS_ON: Record<string, string> = { claude: 'Claude Code', antigravity: 'Antigravity', codex: 'Codex', generic: 'Other' };

/** Files agents changed that you have not kept or undone yet, by chat; and each job's separate copy of your project. */
function ChangesTab({ bridge, dashboard }: { bridge: Bridge; dashboard: Dashboard | undefined }) {
  const works = dashboard ? [...dashboard.now, ...dashboard.recent] : [];
  const key = works.map((work) => `${work.sessionId}:${work.updatedAt}`).join(',');
  const [chats, setChats] = useState<{ work: Work; files: FileChange[] }[]>([]);
  const [copies, setCopies] = useState<{ worktree: Worktree; files: FileChange[] }[]>([]);
  const [note, setNote] = useState<string | undefined>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    void Promise.all(
      works.map(async (work) => {
        const answer = await bridge.request('session.changes', { sessionId: work.sessionId });
        return { work, files: answer.ok ? answer.value.files : [] };
      }),
    ).then((all) => current && setChats(all.filter((entry) => entry.files.length)));
    void bridge.request('worktrees.list', {}).then(async (answer) => {
      const ready = answer.ok ? answer.value.filter((worktree) => worktree.state === 'ready') : [];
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
  const done = (answer: { ok: boolean; error?: { issues: string[]; code: string } }, said: string) => {
    setNote(answer.ok ? said : answer.error?.issues[0] || answer.error?.code);
    setVersion((n) => n + 1);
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

/** Every chat in this project, newest first. Helpers are listed under the chat that started them. */
function HistoryTab({ bridge }: { bridge: Bridge }) {
  const [filter, setFilter] = useState('');
  const sessions = useLive(bridge, async () => {
    const answer = await bridge.request('sessions.list', {});
    return answer.ok ? answer.value : undefined;
  });
  if (!sessions) {
    return <p className="empty">Loading…</p>;
  }
  const wanted = filter.trim().toLowerCase();
  const tops = sessions
    .filter((session) => !session.parentSessionId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter((session) => !wanted || session.agentName.toLowerCase().includes(wanted) || sessions.some((other) => other.parentSessionId === session.id && other.agentName.toLowerCase().includes(wanted)));
  const row = (session: Session, helper: boolean) => {
    const state = STATE[CHAT_STATE[session.state]];
    return (
      <button type="button" key={session.id} className={`hist-row${helper ? ' helper' : ''}`} onClick={() => void bridge.host('host.openChat', { sessionId: session.id })}>
        <Icon name={helper ? 'arrow-small-right' : 'comment'} />
        <span className="node-agent">{session.agentName}</span>
        <span className={`pill tone-${state.tone}`}>{session.state === 'stopped' ? 'Closed' : state.word}</span>
        <span className="spacer" />
        <span className="node-time">{new Date(session.updatedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
      </button>
    );
  };
  return (
    <>
      <div className="top-actions">
        <input className="filter" type="search" placeholder="Filter by agent" aria-label="Filter chats by agent" value={filter} onChange={(event) => setFilter(event.target.value)} />
      </div>
      {tops.length ? (
        tops.map((session) => (
          <div key={session.id} className="hist-group">
            {row(session, false)}
            {sessions.filter((other) => other.parentSessionId === session.id).map((other) => row(other, true))}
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

/** How much of each AI tool's allowance is used, and when it starts again. Read without spending any. */
export function UsageCards({ rows }: { rows: UsageRow[] }) {
  const kinds = [...new Set(rows.map((row) => row.runnerKind))];
  return (
    <>
      {kinds.map((kind) => (
        <section key={kind} className="work">
          <div className="work-head">
            <Icon name="dashboard" />
            <span className="work-title">{RUNS_ON[kind] ?? kind}</span>
          </div>
          {rows
            .filter((row) => row.runnerKind === kind)
            .map((row) => (
              <div key={row.label} className="limit">
                <span className="limit-label">{row.label}</span>
                <span className="limit-value">
                  {Math.round(row.usedPercent)}% used{row.resetsAt ? ` · starts again ${new Date(row.resetsAt).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}
                </span>
                <span className={`bar${row.usedPercent >= 90 ? ' full' : row.usedPercent >= 70 ? ' high' : ''}`}>
                  <i style={{ width: `${Math.min(100, Math.max(0, row.usedPercent))}%` }} />
                </span>
              </div>
            ))}
        </section>
      ))}
    </>
  );
}

function UsageTab({ bridge }: { bridge: Bridge }) {
  const usage = useLive(bridge, async () => {
    const answer = await bridge.request('usage.get', {});
    return answer.ok ? answer.value.limits : undefined;
  });
  const [reading, setReading] = useState(false);
  return (
    <>
      <div className="top-actions">
        <button
          type="button"
          className="btn sm"
          disabled={reading}
          onClick={() => {
            setReading(true);
            void bridge.request('usage.refresh', {}).finally(() => setReading(false));
          }}
        >
          <Icon name="refresh" /> {reading ? 'Reading…' : 'Read again now'}
        </button>
        <span className="hint">Reading usage costs nothing.</span>
      </div>
      {usage?.length ? (
        <UsageCards rows={usage} />
      ) : (
        <div className="empty-card">
          <div className="empty-card-head">
            <Icon name="dashboard" /> Nothing heard yet
          </div>
          <span>Usage for each AI tool appears here once it has been read.</span>
        </div>
      )}
    </>
  );
}
