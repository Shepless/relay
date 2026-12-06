import { useClock } from '../ui';
import { useContext, useEffect, useState } from 'react';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { KnowledgeTopic } from '../../../src/shared/contracts/knowledge';
import type { Proposal } from '../../../src/shared/contracts/runtimeApi';
import type { Team, TeamAgent } from '../../../src/shared/contracts/team';
import type { Bridge } from '../bridge';
import { useView } from '../views';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import { Button } from '../Button';
import { GitGraph } from '../next/GitGraph';
import { leftBehind, gitLog, movedFrom, type GitActions } from '../next/GitPanel';
import type { GitActivityView, GitCommit } from '../../../src/shared/contracts/git';
import { useQuery } from '../query';
import { Viewer } from '../viewer/Viewer';
import { TIER_LABEL, liveStates } from '../team/TeamTab';
import { Num, StatusDot } from './Slices';
import { Panel } from '../kit/Panel';
import { Chip, About, BarActions, Code, Delta, Disclosure, Empty, FileRow, Hint, Label, Line, PaneBar, Row, SlideOver, Tabs } from '../kit';
import { hostCapabilities } from '../hostCapabilities';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { agoOf, tagOf, type ChatRow, type SliceEntry } from './model';
import type { FileHistoryRow } from '../../../src/shared/contracts/slices';

export { TIER_ROWS, ModelTiersEditor, movedInPool, poolHas, tierEntryOf } from './settings/ModelTiers';
export { useAppPrefs, useThemePref, SetupBanner, THEMES, GlobalGeneralRows, ProjectGeneralRows, ReadyRow, type AppPrefs } from './settings/GeneralRows';
export { ApprovalsTab } from './settings/Approvals';
export { BUDGETS, lengthOf, TestsTab } from './settings/TestsTab';
export {
  ProjectSettingsSection,
  GlobalSettingsSection,
  SettingsSection,
  PROJECT_SETTINGS_TABS,
  GLOBAL_SETTINGS_TABS,
  SETTINGS_TABS,
  type ProjectSettingsTab,
  type GlobalSettingsTab,
  type SettingsTab,
} from './settings/SettingsSections';



/**
 * Earlier chats (Approach B): the old chats, newest first, under Today, Yesterday and Earlier, in the drawer over the
 * Project page; a row is its name and when and nothing else (the owner, 2026-11-27, chat.html), and opens its chat to
 * read and carry on. A row has no state ("is working", "asks you"): those are in Needs you and Working now. At
 * its foot, "Delete chats older than a week", when there are any.
 */
export function EarlierChats({ rows, onPick, now: given, old, onDeleteOld }: { rows: ChatRow[]; onPick(id: string): void; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; old: number; onDeleteOld(): void }) {
  const now = useClock(given);
  const today = new Date(now).toDateString();
  const yesterday = new Date(now - 24 * 60 * 60 * 1000).toDateString();
  const groupOf = (at: number) => {
    const day = new Date(at).toDateString();
    return day === today ? 'Today' : day === yesterday ? 'Yesterday' : 'Earlier';
  };
  const groups = (['Today', 'Yesterday', 'Earlier'] as const).map((label) => ({ label, rows: rows.filter((row) => groupOf(row.at) === label) })).filter((group) => group.rows.length);
  return (
    <>
      <div className="k-chatlist">
        {groups.map((group) => (
          <section key={group.label} className="k-cl-day" aria-label={group.label}>
            <Label>{group.label}</Label>
            <div className="k-cl-rows">
              {group.rows.map((row) => (
                <button type="button" key={row.id} className="k-ci" onClick={() => onPick(row.id)}>
                  <span className="k-ci-dot" aria-hidden="true" />
                  <b>{row.title}</b>
                  <span className="k-ci-at">{dayOf(row.at, now)}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
        {!rows.length ? <p className="k-empty">No earlier chats.</p> : null}
      </div>
      {old ? (
        <button type="button" className="k-ghost k-cl-old" onClick={onDeleteOld}>
          Delete chats older than a week · {old}
        </button>
      ) : null}
    </>
  );
}

/** When, as a chat list says it: the time today, else the day ("24 Nov"). */
export function dayOf(at: number, now: number): string {
  const when = new Date(at);
  return new Date(now).toDateString() === when.toDateString() ? when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : when.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/**
 * Agents (Approach B): one full-bleed list of hairline rows, no boxes. A row is a dot for whether it is at work (or asks
 * the owner something), its name with what it is for on one line under it, and its tier (the tiers alone decide what it
 * runs on). One that asks the owner something first, then those at work, then the rest, each in the team's own order.
 */
export function AgentList({ agents, dashboard, asking, selected, onPick, onNew, onMap }: { /** Undefined until the team has been read. */ agents: TeamAgent[] | undefined; /** What each AI tool offers (no longer read here: the line says the tier). */ catalog: Team['catalog']; dashboard: Dashboard | undefined; /** The agents that ask the owner something, from the one list of what needs them (src/shared/needs.ts). */ asking: ReadonlySet<string>; selected: string | undefined; onPick(name: string): void; onNew(): void; onMap(): void }) {
  const live = liveStates(dashboard);
  const standing = (agent: TeamAgent): 'needs' | 'work' | null => (asking.has(agent.name) ? 'needs' : live.get(agent.name) === 'working' || live.get(agent.name) === 'starting' ? 'work' : null);
  const rank = { needs: 0, work: 1 } as const;
  const ordered = (agents ?? []).map((agent, index) => ({ agent, index, now: standing(agent) })).sort((a, b) => (a.now ? rank[a.now] : 2) - (b.now ? rank[b.now] : 2) || a.index - b.index);
  return (
    <>
      <PaneBar
        title="Agents"
        action={
          <>
            <Button onClick={onMap}>Team map</Button>
            <Button onClick={onNew}>New agent</Button>
          </>
        }
      />
      <div className="ag-list">
        {ordered.map(({ agent, now }) => (
          <button type="button" key={agent.name} className="ag-row" aria-current={selected === agent.name ? 'true' : undefined} title={[now === 'needs' ? 'Asks you something' : now === 'work' ? 'Working' : '', agent.description ?? ''].filter(Boolean).join(': ') || agent.name} onClick={() => onPick(agent.name)}>
            <StatusDot tone={now ?? 'idle'} />
            <span className="ag-row-t">
              <b>{agent.name}</b>
              {agent.description ? <span>{agent.description}</span> : null}
            </span>
            {agent.tier ? <Chip>{`${TIER_LABEL[agent.tier]} tier`}</Chip> : null}
          </button>
        ))}
        {/* (never "no agents" before the team has been read: the engine may be busy starting) */}
        {!agents ? <p className="k-empty">Reading the team…</p> : !agents.length ? <p className="k-empty">No agents yet. New agent makes one.</p> : null}
      </div>
    </>
  );
}

/** Beside an agent: what it is working on now, as hairline rows under a label (who it hands work to and what it knows are on its page). */
export function AgentSide({ working }: { working: string[] }) {
  return (
    <section className="ag-side">
      <div className="k-label">
        <span>Working on</span>
        <b>{working.length || ''}</b>
      </div>
      {working.length ? (
        <div className="ag-side-rows">
          {working.map((item) => (
            <div key={item} className="ag-side-row">
              <span>{item}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="k-empty">Nothing right now.</p>
      )}
    </section>
  );
}

/** When a topic was last confirmed, as other times are said: "today", "1d ago". */
const checkedAgo = (day: string) => {
  const days = Math.round((new Date(new Date().toDateString()).getTime() - new Date(`${day}T00:00:00`).getTime()) / 86_400_000);
  return days <= 0 ? 'today' : `${days}d ago`;
};

/** Where a topic stands, in a few words and a tone: being checked, out of date (with what), or up to date and since when. */
export function topicStanding(topic: KnowledgeTopic): { word: string; tone: 'done' | 'needs' | 'work'; why?: string } {
  return topic.upkeep.state === 'running'
    ? { word: `Being ${topic.upkeep.kind === 'deep' ? 'researched' : 'checked'}`, tone: 'work' }
    : topic.toCheck.length
      ? { word: 'Out of date', tone: 'needs', why: topic.toCheck.map((issue) => issue.text).join(' ') }
      : { word: `Up to date${topic.verified ? ` · ${checkedAgo(topic.verified)}` : ''}`, tone: 'done' };
}

export function TopicList({ topics, selected, onPick, onNew, suggestions }: { /** Undefined until the knowledge has been read. */ topics: KnowledgeTopic[] | undefined; selected: string | undefined; onPick(name: string): void; onNew(): void; suggestions: number }) {
  return (
    <>
      <PaneBar title="Knowledge" action={<Button onClick={onNew}>New topic</Button>} />
      {suggestions ? (
        <button type="button" className="rl-item" aria-current={selected === '' ? 'true' : undefined} onClick={() => onPick('')}>
          <Num>{suggestions}</Num>
          <b>Suggested by agents</b>
          <span className="rl-ago" />
          <span className="rl-sub rl-needs-text">To add, or dismiss</span>
        </button>
      ) : null}
      {/* (one line each: how it stands as a dot, its name, and since when; the owner, 2026-11-29) */}
      {(topics ?? []).map((topic) => {
        const stands = topicStanding(topic);
        return (
          <button type="button" key={topic.name} className="rl-item rl-item-one" aria-current={selected === topic.name ? 'true' : undefined} title={stands.why ?? stands.word} onClick={() => onPick(topic.name)}>
            <StatusDot tone={stands.tone === 'needs' ? 'needs' : stands.tone === 'work' ? 'work' : 'done'} />
            <b>{topic.title}</b>
            <span className={`rl-ago${stands.tone === 'needs' ? ' rl-needs-text' : ''}`}>{stands.tone === 'done' ? stands.word.replace(/^Up to date · /, '').replace(/^Up to date$/, '') : stands.word}</span>
          </button>
        );
      })}
      {!topics ? <p className="k-empty">Reading the knowledge…</p> : !topics.length ? <p className="k-empty">No knowledge yet. A topic is what agents are told about a part of the project.</p> : null}
    </>
  );
}

/** What agents suggested for knowledge, each to add or dismiss. */
export function Suggestions({ proposals, onResolve }: { proposals: Proposal[]; onResolve(id: string, accept: boolean): void }) {
  if (!proposals.length) {
    return null;
  }
  return (
    <div className="k-stack" style={{ minWidth: 0, maxWidth: '100%' }}>
      <PageTitle>Suggested by agents</PageTitle>
      <About>What agents learned while working that they think is worth keeping. Add it to the knowledge, or dismiss it.</About>
      {proposals.map((proposal) => (
        <div key={proposal.id} className="k-box" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          <b>{proposal.kind === 'note' ? `A note for ${proposal.topic}` : `A new topic: ${proposal.title}`}</b>
          <span className="rl-muted">
            {proposal.text} · suggested by {proposal.agent}
          </span>
          <div className="k-line" style={{ flexWrap: 'wrap' }}>
            <Button variant="primary" size="sm" onClick={() => onResolve(proposal.id, true)}>
              Add it
            </Button>
            <Button size="sm" onClick={() => onResolve(proposal.id, false)}>
              Dismiss
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}


export { ReleaseBox, MilestonePage } from './Milestone';

/** A file, shown inside Relay: a slice's plan, a receipt, a file an agent names. A file it links to opens the same way. */
export function FileView({ bridge, path, cwd, sessionId, line, onFile }: { bridge: Bridge; path: string; cwd?: string; sessionId?: string; line?: number; onFile(path: string, from: { cwd?: string; line?: number; sessionId?: string }): void }) {
  const found = useQuery(bridge, async () => {
    const answer = await bridge.host('host.viewer.inRelay', { path, ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}) });
    return answer.ok ? answer.value : null;
  }, { key: [path, cwd, sessionId] }).value;
  if (found === undefined) {
    return <p className="rl-muted rl-mid">Opening {path}…</p>;
  }
  if (found === null) {
    return <p className="rl-muted rl-mid">{path} could not be opened.</p>;
  }
  if (found.page) {
    return <PageView bridge={bridge} file={found.file} page={found.page} sessionId={sessionId} />;
  }
  return (
    <div className="rl-embed rl-embed-fill">
      <Viewer bridge={bridge} file={found.file} src={found.src} line={line} sessionId={sessionId} pdfWorker={found.pdfWorker} onFile={onFile} />
    </div>
  );
}

/**
 * A file opened anywhere in Relay, over the whole window (signed off 2026-11-27, docs/design/mockups/
 * chat-files-options.html): its name and folder, ⋯ for the apps that suit it (a page in the browser, a picture or a
 * PDF in Preview, any file in VS Code or Finder, its path copied), and ✕. Escape, ✕ or a click outside it closes it.
 */
export function FileModal({ bridge, path, cwd, sessionId, line, onClose, onFile, at = 'file', onTab, entries = [], onSlice }: { bridge: Bridge; path: string; cwd?: string; sessionId?: string; line?: number; onClose(): void; onFile(path: string, from: { cwd?: string; line?: number; sessionId?: string }): void; /** Which of its tabs it opens at: the file, or its history. */ at?: 'file' | 'history'; /** Syncs tab changes with the URL `?file=...&tab=...`. */ onTab?(tab: 'file' | 'history'): void; /** The project's slices, to name the ones in its history. */ entries?: SliceEntry[]; /** A slice in its history is picked. */ onSlice?(specPath: string): void }) {
  const found = useQuery(bridge, async () => {
    const answer = await bridge.host('host.viewer.inRelay', { path, ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}) });
    return answer.ok ? answer.value : null;
  }, { key: [path, cwd, sessionId] }).value;
  const [menu, setMenu] = useState(false);
  // Its history: which slices and agents changed it, when and why (fileHistory, the one rule); a tab only when it has one
  const history = useView<FileHistoryRow[]>(bridge, `fileHistory:${path}`);
  const [tab, setTab] = useState<'file' | 'history'>(at);
  useEffect(() => {
    setTab(at);
  }, [at]);
  const tabbed = !!history?.length || tab === 'history';
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (document.querySelector('.cmd-wrap, .k-sheet, .k-dialog')) {
          return;
        }
        event.stopPropagation();
        if (menu) {
          setMenu(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [menu, onClose]);
  const file = found?.file ?? path;
  const name = file.split(/[\\/]/).pop() ?? file;
  const folder = folderOf(file, cwd ?? null);
  const act = (action: 'edit' | 'open' | 'reveal' | 'browser') => (setMenu(false), void bridge.host('host.viewer.act', { file, action, ...(sessionId ? { sessionId } : {}) }));
  const isWeb = hostCapabilities().isWeb;
  const page = !!found?.page || /\.html?$/i.test(name);
  const picture = /\.(png|jpe?g|gif|webp|svg|pdf)$/i.test(name);
  const offered: ({ label: string; run(): void } | null)[] = [
    page ? { label: 'Open in your browser', run: () => act('browser') } : null,
    !isWeb && picture ? { label: 'Open in Preview', run: () => act('open') } : null,
    !isWeb ? { label: 'Open in VS Code', run: () => act('edit') } : null,
    !isWeb ? { label: 'Show in Finder', run: () => act('reveal') } : null,
  ];
  const items = offered.filter((item): item is { label: string; run(): void } => !!item);
  return (
    <div className="k-fmodal" onClick={(event) => (event.target === event.currentTarget ? onClose() : undefined)}>
      <div className="k-fbox" role="dialog" aria-label={name}>
        <div className="k-slide-grab" aria-hidden="true" />
        <header className="k-fbar">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 2.5h5l3 3v8H4z M9 2.5v3h3" fill="none" stroke="currentColor" strokeWidth="1.2" />
          </svg>
          <b>{name}</b>
          <span className="k-fpath" title={file}>
            {folder}
          </span>
          <span className="k-grow" />
          <span className="k-fmenu">
            <button type="button" className="k-ficon" aria-haspopup="menu" aria-expanded={menu} title="Open it elsewhere" onClick={() => setMenu(!menu)}>
              ⋯
            </button>
            {menu ? (
              <div className="k-fmenu-list" role="menu">
                {items.map((item) => (
                  <button key={item.label} type="button" role="menuitem" onClick={item.run}>
                    {item.label}
                  </button>
                ))}
                {items.length ? <hr /> : null}
                <button type="button" role="menuitem" onClick={() => (setMenu(false), void navigator.clipboard?.writeText(file))}>
                  Copy its path
                </button>
              </div>
            ) : null}
          </span>
          <button type="button" className="k-ficon" aria-label="Close" title="Close (Esc)" onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="k-fbody" onClick={() => (menu ? setMenu(false) : undefined)}>
          {tabbed ? (
            <div className="k-stack k-fbody-tabs">
              <Tabs
                tabs={[
                  { id: 'file', label: 'The file' },
                  { id: 'history', label: 'History', ...(history ? { n: history.length } : {}) },
                ]}
                value={tab}
                onChange={(id) => {
                  const next = id === 'history' ? 'history' : 'file';
                  setTab(next);
                  onTab?.(next);
                }}
                label={path}
              />
            </div>
          ) : null}
          {tab === 'history' ? (
            <div className="k-stack k-fbody-list">
              <FileHistory rows={history} entries={entries} onSlice={onSlice} />
            </div>
          ) : (
            // (the file's own page bar is the modal's header: nothing it would put there is drawn twice)
            <InsideRelay.Provider value={{ actions: null, title: null, openFile: (other) => onFile(other, { cwd, sessionId }) }}>
              {found === undefined ? (
                <p className="rl-muted rl-mid">Opening {name}…</p>
              ) : found === null ? (
                <p className="rl-muted rl-mid">{path} could not be opened.</p>
              ) : found.page ? (
                <iframe className="rl-page" title={name} sandbox="allow-scripts allow-modals" src={found.page} />
              ) : (
                <div className="rl-embed rl-embed-fill">
                  <Viewer bridge={bridge} file={found.file} src={found.src} line={line} sessionId={sessionId} pdfWorker={found.pdfWorker} onFile={onFile} />
                </div>
              )}
            </InsideRelay.Provider>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A file's history (stage 3, the signed-off mock-up's C): each change an agent made to it for a slice, newest first,
 * as a row that opens its slice: the slice's number and title, when, and under it where it belongs, who, which try,
 * its lines and the reason given.
 */
export function FileHistory({ rows, entries, onSlice, now = Date.now() }: { rows: FileHistoryRow[] | undefined; entries: SliceEntry[]; onSlice?(specPath: string): void; now?: number }) {
  if (rows === undefined) {
    return <p className="k-empty">Reading its history…</p>;
  }
  if (!rows.length) {
    return <p className="k-empty">No agent has changed it in a slice since Relay kept a record of the work.</p>;
  }
  const slices = new Set(rows.map((row) => row.specPath ?? row.runId)).size;
  return (
    <>
      <Hint>
        Changed by {slices} slice{slices === 1 ? '' : 's'}, newest first.{onSlice ? ' Each opens its slice.' : ''}
      </Hint>
      {rows.map((row) => {
        const entry = entries.find((one) => one.slice.specPath === row.specPath);
        return (
          <Row
            key={`${row.runId}:${row.at}`}
            lead={<Num>{entry?.n ?? '·'}</Num>}
            title={entry?.slice.title ?? row.specPath ?? 'A job outside the roadmap'}
            when={dayOf(row.at, now)}
            onClick={entry && onSlice ? () => onSlice(entry.slice.specPath) : undefined}
            sub={
              <>
                <span>{[entry ? tagOf(entry.milestone) : '', row.agent, row.try > 1 ? `try ${row.try}` : ''].filter(Boolean).join(' · ')}</span>
                <Delta added={row.added} removed={row.removed} />
                {row.why ? <span>{row.why}</span> : <span className="rl-muted">no reason given</span>}
              </>
            }
          />
        );
      })}
    </>
  );
}

/** A file's folder as Relay says it: inside the project, from there; else as it is, home written as ~. */
function folderOf(path: string, cwd: string | null): string {
  const folder = path.replace(/[\\/][^\\/]*$/, '');
  const base = cwd?.replace(/\/+$/, '');
  return base && (folder === base || folder.startsWith(`${base}/`)) ? folder.slice(base.length + 1) : folder.replace(/^\/Users\/[^/]+/, '~');
}

/**
 * A web page an agent made (a mock-up), shown live in the middle of Relay: in a sealed frame, its own scripts
 * running, with nothing from the network. Reload reads it again as it is now.
 */
function PageView({ bridge, file, page, sessionId }: { bridge: Bridge; file: string; page: string; sessionId?: string }) {
  const [again, setAgain] = useState(0);
  const name = file.split('/').pop() ?? file;
  return (
    <>
      <PageTitle>{name}</PageTitle>
      <ActionBar>
        <BarActions
          actions={[
            { label: 'Reload', icon: 'refresh', title: 'Reads the page again, as it is now', run: () => setAgain((n) => n + 1) },
            { label: 'Open in browser', icon: 'link-external', title: 'Opens it in your web browser', run: () => void bridge.host('host.viewer.act', { file, action: 'browser', ...(sessionId ? { sessionId } : {}) }) },
          ]}
        />
      </ActionBar>
      <iframe key={again} className="rl-page" title={name} sandbox="allow-scripts allow-modals" src={`${page}&r=${again}`} />
    </>
  );
}

/** What starting the product printed, read again every few seconds while it is looked at. */
export function LogView({ bridge }: { bridge: Bridge }) {
  const log = useQuery(bridge, async () => {
    const answer = await bridge.host('host.run.logText', {});
    return answer.ok ? answer.value.log : undefined;
  }, { tables: ['product_runs'], everyMs: 2000 }).value;
  return (
    <>
      <PageTitle>The log of the running product</PageTitle>
      <pre className="rl-log" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%', overflowX: 'hidden' }}>
        {log ?? 'Reading it…'}
      </pre>
    </>
  );
}

/**
 * Git: the project's branches as a picture (main, each milestone's branch, each slice's, and where they
 * merged), what was left behind for the owner to decide, then everything Relay did, folded.
 */
export function GitSection({ bridge, git, act, now: given, selected, onPick, onCommits }: { bridge: Bridge; git: GitActivityView | undefined; act: GitActions; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; selected?: string; onPick?(hash: string): void; onCommits?(commits: GitCommit[]): void }) {
  const now = useClock(given);
  const inside = useContext(InsideRelay);
  const [tab, setTab] = useState<'branches' | 'worktrees'>('branches');
  const [localPick, setLocalPick] = useState<string | undefined>(selected);
  const pickedHash = onPick ? selected : localPick;
  const handlePick = (hash: string) => {
    if (onPick) {
      onPick(hash);
      return;
    }
    setLocalPick((prev) => (prev === hash ? undefined : hash));
  };
  const closeDrawer = () => {
    setLocalPick(undefined);
  };
  const worktrees = useView<RuntimeResult<'worktrees.list'>>(bridge, 'worktrees');
  return (
    <>
      <PageTitle>Git</PageTitle>
      <About>{git?.branch ? `Your branch is ${git.branch}. Relay never commits your own work, and never pushes.` : 'Relay never commits your own work, and never pushes.'}</About>
      {!git ? (
        <p className="rl-muted">Loading…</p>
      ) : !git.repoRoot ? (
        <p className="rl-muted">This project is not in git, so Relay does nothing with git here.</p>
      ) : (
        <>
          {git.leftovers.length ? <div className="rl-subject">{leftBehind(git, act)}</div> : null}
          {/* (two tabs: the branches as a picture, and the folders the work is built in, moved here from Settings: the owner, 2026-11-28) */}
          <Tabs<'branches' | 'worktrees'> label="Git" tabs={[{ id: 'branches', label: 'Branches' }, { id: 'worktrees', label: 'Worktrees', n: worktrees?.length || undefined }]} value={tab} onChange={setTab} />
          {tab === 'branches' ? (
            <>
              <p className="rl-muted">Click a commit to see what it changed.</p>
              <GitGraph bridge={bridge} now={now} selected={pickedHash} onPick={handlePick} onCommits={onCommits} />
              <Disclosure label="Everything Relay did with git, step by step">
                <div className="rl-subject">{gitLog(git, now)}</div>
              </Disclosure>
            </>
          ) : (
            <Worktrees worktrees={worktrees} />
          )}
          {!onPick && tab === 'branches' && pickedHash ? (
            <SlideOver label="Commit" auto onClose={closeDrawer}>
              {({ title, actions }) => (
                <InsideRelay.Provider value={{ ...inside, title, actions }}>
                  <PageTitle>Commit</PageTitle>
                  <CommitSide bridge={bridge} hash={pickedHash} now={now} />
                </InsideRelay.Provider>
              )}
            </SlideOver>
          ) : null}
        </>
      )}
    </>
  );
}

/** The folders each slice and milestone is built in, while they are kept: the Git page's second tab. */
function Worktrees({ worktrees }: { worktrees: RuntimeResult<'worktrees.list'> | undefined }) {
  return (
    <div className="k-stack rl-narrowcol" style={{ minWidth: 0, maxWidth: '100%', marginTop: 12 }}>
      {worktrees?.length ? (
        <div className="rl-rows" style={{ minWidth: 0 }}>
          {worktrees.map((worktree) => (
            <div key={worktree.id} className="rl-rowline rl-rowline-top" style={{ minWidth: 0, flexWrap: 'wrap', gap: 8 }}>
              <span className="codicon codicon-folder rl-muted" aria-hidden="true" />
              <span className="k-grow rl-rowtext" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <b>
                  <code style={{ overflowWrap: 'anywhere' }}>{worktree.branch}</code>
                </b>
                <span className="rl-muted rl-path" style={{ overflowWrap: 'anywhere', wordBreak: 'break-all' }}>
                  {worktree.path}
                </span>
              </span>
              <span className={`k-chip ${worktree.state === 'ready' ? 'k-chip-work' : 'k-chip-quiet'}`}>{worktree.state === 'ready' ? 'In use' : worktree.state}</span>
            </div>
          ))}
        </div>
      ) : (
        <Empty>No active worktrees: nothing is being built.</Empty>
      )}
      <Disclosure label="How worktrees work">
        <p className="rl-muted">Each slice and each milestone is built in a folder of its own, on its own branch, so nothing touches your project until it is merged. They are removed automatically once merged.</p>
      </Disclosure>
    </div>
  );
}

/**
 * Beside the picture of the branches: what the commit that was clicked changed, file by file, and the
 * slice or milestone it belongs to, one click away.
 */
export function CommitSide({ bridge, hash, owner, now: given }: { bridge: Bridge; hash: string; owner?: { label: string; open(): void }; /** The time now; left out, the shared clock's (`useClock`). */ now?: number }) {
  const now = useClock(given);
  const detail = useQuery(bridge, async () => {
    const answer = await bridge.host('host.git.commit', { hash });
    return answer.ok ? answer.value : null;
  }, { key: [hash] }).value;
  if (detail === undefined) {
    return (
      <section>
        <p className="k-empty">Reading it…</p>
      </section>
    );
  }
  if (detail === null) {
    return (
      <section>
        <p className="k-empty">This commit could not be read.</p>
      </section>
    );
  }
  const added = detail.files.reduce((sum, file) => sum + (file.added ?? 0), 0);
  const removed = detail.files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
  return (
    <div className="k-stack" style={{ minWidth: 0, maxWidth: '100%' }}>
      <section style={{ minWidth: 0 }}>
        <Label end={agoOf(detail.at, now)}>{detail.merge ? 'A merge' : 'A commit'}</Label>
        <b className="rl-commit-subject" style={{ overflowWrap: 'anywhere', display: 'block' }}>{detail.subject}</b>
        <Line>
          <Code>{detail.hash.slice(0, 7)}</Code>
        </Line>
        {detail.body ? (
          <p className="rl-commit-body" style={{ overflowWrap: 'anywhere' }}>
            {detail.body}
          </p>
        ) : null}
        {owner ? (
          <Line>
            <Button to onClick={owner.open}>
              {owner.label}
            </Button>
          </Line>
        ) : null}
      </section>
      <section style={{ minWidth: 0 }}>
        {/* (lines added and taken away are green and red, here as everywhere) */}
        <Label end={detail.files.length ? <Delta added={added} removed={removed} /> : undefined}>
          {detail.merge ? 'What it brought in' : 'What it changed'}
          {detail.files.length ? ` · ${detail.files.length} file${detail.files.length === 1 ? '' : 's'}` : ''}
        </Label>
        {detail.files.length ? (
          <Panel title="Files" open>
            {detail.files.slice(0, 60).map((file) => {
              const where = movedFrom(file.path);
              return <FileRow key={file.path} path={where.path} from={where.from} added={file.added ?? null} removed={file.removed ?? null} />;
            })}
          </Panel>
        ) : null}
        {detail.files.length > 60 ? <p className="k-empty">and {detail.files.length - 60} more</p> : null}
        {!detail.files.length ? <p className="k-empty">No file was changed by it.</p> : null}
      </section>
    </div>
  );
}
