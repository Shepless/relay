import { Markdown } from '../Markdown';
import { useClock } from '../ui';
import { milestoneProgress, milestoneStanding } from '../../../src/shared/needs';
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { readySaid } from '../../../src/shared/core';
import type { CoreView } from '../../../src/shared/contracts/core';
import type { Dashboard } from '../../../src/shared/contracts/dashboard';
import type { HealthReport } from '../../../src/shared/contracts/health';
import type { KnowledgeTopic } from '../../../src/shared/contracts/knowledge';
import type { PlanMilestone } from '../../../src/shared/contracts/plan';
import type { ProjectSetup } from '../../../src/shared/contracts/projectSetup';
import type { Proposal } from '../../../src/shared/contracts/runtimeApi';
import type { Team, TeamAgent } from '../../../src/shared/contracts/team';
import type { Bridge, HostResult } from '../bridge';
import { useView, useWantModels } from '../views';
import type { RuntimeResult } from '../../../src/shared/contracts/runtimeApi';
import { Button } from '../Button';
import type { PlanActions } from '../cockpit/Plan';
import { GitGraph } from '../next/GitGraph';
import { leftBehind, gitLog, movedFrom, type GitActions } from '../next/GitPanel';
import type { RoadmapActions } from '../next/Roadmap';
import type { GitActivityView, GitCommit } from '../../../src/shared/contracts/git';
import { useQuery } from '../query';
import { Viewer } from '../viewer/Viewer';
import { TIER_LABEL, liveStates, modelName, useTeam } from '../team/TeamTab';
import { Choice } from '../team/AgentEditor';
import { Dot, FailureCard, Num, SliceItem, StatusDot } from './Slices';
import { Panel } from '../kit/Panel';
import { Chip, About, Bar, BarActions, Box, Code, Delta, Disclosure, Empty, FileRow, Hint, KeyValue, Label, Line, PaneBar, Row, Select, Setting, SlideOver, Spinner, Switch, Tabs, TextInput } from '../kit';
import { getWebPushState, subscribeWebPush, unsubscribeWebPush, webUpdateController, type ServerStatusData, type WebServerUpdateSnapshot } from '../webClient';
import {
  NOTIFICATION_EVENTS,
  NOTIFICATION_GROUPS,
  normalizeNotificationPrefs,
  type NotificationEvent,
  type NotificationEventPrefs,
} from '../../../src/shared/notifications';
import { hostAdapter } from '../hostAdapter';
import { hostCapabilities } from '../hostCapabilities';
import { ServerOpsPanel } from './ServerOpsPanel';
import { FieldRow, FieldRows } from './FieldRow';
import { Feedback, useFeedback } from '../feedback';
import type { ModelTiersView, Theme } from '../../../src/shared/contracts/webviewProtocol';
import { ActionBar, InsideRelay, PageTitle } from '../inside';
import { agoOf, tagOf, type ChatRow, type SliceEntry } from './model';
import type { FileHistoryRow } from '../../../src/shared/contracts/slices';
import { deleteStagedUpload, formatBytes, listStagedUploads, type StagedUploadInfo } from '../uploads';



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

/**
 * Ready to build (docs/plans/relay-core.md, rule 4): whether the project can be installed and tested in a fresh copy,
 * as one row under "Relay's new core". Its words are THE sentence (`readySaid`), which Relay's note in the project's
 * chat is made from too; what can be done about it is beside it. Nothing is shown while the new core is off.
 */
export function ReadyRow({ core, now, onDo, field }: { core: CoreView | undefined; now: number; onDo(what: 'run' | 'fix'): void; /** As a hairline `field` row (Project Settings, Approach B) rather than a kit setting. */ field?: boolean }) {
  const ready = readySaid(core, now);
  if (!ready) {
    return null;
  }
  const Each = field ? FieldRow : Setting;
  return (
    <Each name={ready.head} help={ready.rest || undefined}>
      <div className="k-line">
        {ready.working ? <Spinner label="Checking" /> : null}
        {ready.state === 'not_ready' && !ready.working ? <Button onClick={() => onDo('fix')}>Ask Lead to fix it</Button> : null}
        {ready.state !== 'checking' && !ready.working ? <Button onClick={() => onDo('run')}>Check again</Button> : null}
      </div>
    </Each>
  );
}

/** Settings: what is left to set up in this project and what Relay noticed about itself, and what the owner has allowed. Agents, knowledge, usage and the worktrees (on the Git page) have sections of their own. */
function formatServerSummary(status: ServerStatusData, lastResult?: { ok?: boolean; message?: string; rolledBack?: boolean } | null): string {
  const parts: string[] = [`v${status.version}`];
  if (status.hostname) {
    parts.push(status.hostname);
  }
  const mins = Math.floor(status.uptimeSec / 60);
  const hrs = Math.floor(mins / 60);
  parts.push(hrs > 0 ? `up ${hrs}h ${mins % 60}m` : `up ${mins}m`);
  parts.push(`${status.enginesUp}/${status.projects} engines`);
  if (Array.isArray(status.loadAvg) && typeof status.loadAvg[0] === 'number') {
    const cores = typeof status.cpuCount === 'number' && status.cpuCount > 0 ? ` (${status.cpuCount}c)` : '';
    parts.push(`CPU ${status.loadAvg[0].toFixed(2)}${cores}`);
  }
  if (status.memory && status.memory.totalSystem > 0) {
    const avail = typeof status.memory.availableSystem === 'number' ? status.memory.availableSystem : status.memory.freeSystem;
    const usedGb = Math.max(0, status.memory.totalSystem - avail) / 1024 ** 3;
    const totalGb = status.memory.totalSystem / 1024 ** 3;
    parts.push(`RAM ${usedGb.toFixed(1)}/${totalGb.toFixed(0)} GB`);
  }
  const freeDisk = status.disk?.freeBytes ?? status.freeDiskBytes;
  const totalDisk = status.disk?.totalBytes;
  if (typeof freeDisk === 'number' && Number.isFinite(freeDisk)) {
    const freeGb = (freeDisk / 1024 ** 3).toFixed(1);
    parts.push(typeof totalDisk === 'number' && totalDisk > 0 ? `Disk ${freeGb}/${(totalDisk / 1024 ** 3).toFixed(0)} GB free` : `${freeGb} GB free`);
  }
  if (status.updateAvailable) {
    parts.push(status.latestTag ? `Update available (${status.latestTag})` : 'Update available');
  } else {
    const lr = lastResult ?? status.updater?.lastResult;
    if (lr && lr.ok === false && lr.message) {
      parts.push(`Last update: ${lr.message}`);
    }
  }
  return parts.join(' · ');
}

function useServerStatus(enabled: boolean) {
  const ctrl = enabled ? webUpdateController() : undefined;
  const [snap, setSnap] = useState<WebServerUpdateSnapshot>(() => ctrl?.status() ?? { status: null, checking: false, updating: false, restarting: false, lastResult: null });
  const [confirmRestart, setConfirmRestart] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) {
      return () => {
        mounted.current = false;
      };
    }
    const off = ctrl?.onStatus((next) => {
      if (mounted.current) {
        setSnap(next);
      }
    });
    if (ctrl) {
      setSnap(ctrl.status());
      void ctrl.check();
    }
    return () => {
      mounted.current = false;
      off?.();
    };
  }, [ctrl, enabled]);

  const checkNow = () => {
    void ctrl?.check();
  };

  const applyUpdate = () => {
    setConfirmRestart(false);
    void ctrl?.install();
  };

  const restartNow = () => {
    setConfirmRestart(false);
    void ctrl?.restart();
  };

  return { snap, confirmRestart, setConfirmRestart, checkNow, applyUpdate, restartNow };
}

function ServerStatusRows({ state }: { state: ReturnType<typeof useServerStatus> }) {
  const { snap, confirmRestart, setConfirmRestart, checkNow, applyUpdate, restartNow } = state;
  const status = snap.status;
  if (!status) {
    return null;
  }
  // (Approach B: the version and whether an update waits are said; uptime, load, memory and disk are behind "Server details")
  const head = status.updateAvailable ? `v${status.version} · ${status.latestTag ? `Update ready: ${status.latestTag}` : 'Update available'}` : `v${status.version}`;
  const help = snap.note ? `${head} — ${snap.note}` : head;
  const busy = snap.updating || snap.restarting || snap.checking;
  return (
    <FieldRow name="Relay server" help={help}>
      <div className="ps-ctl">
        <div className="k-line">
          {status.updateAvailable ? (
            <Button variant="primary" disabled={snap.updating || snap.restarting} onClick={applyUpdate}>
              {snap.updating ? 'Updating…' : status.latestTag ? `Update to ${status.latestTag}` : 'Update available'}
            </Button>
          ) : null}
          <Button variant="link" disabled={busy || confirmRestart} onClick={checkNow}>
            {snap.checking ? 'Checking…' : 'Check for updates'}
          </Button>
        </div>
        <Disclosure label="Server details">
          <div className="ps-more">
            <p>{formatServerSummary(status, snap.lastResult)}</p>
            <div className="k-line">
              {confirmRestart ? (
                <>
                  <Button variant="danger" disabled={snap.updating || snap.restarting} onClick={restartNow}>
                    {snap.restarting ? 'Restarting…' : 'Confirm restart'}
                  </Button>
                  <Button variant="quiet" disabled={snap.restarting} onClick={() => setConfirmRestart(false)}>
                    Cancel
                  </Button>
                </>
              ) : (
                <Button variant="quiet" disabled={busy} onClick={() => setConfirmRestart(true)}>
                  {snap.restarting ? 'Restarting…' : 'Restart the server'}
                </Button>
              )}
            </div>
          </div>
        </Disclosure>
      </div>
    </FieldRow>
  );
}

function ServerStatusRow() {
  const state = useServerStatus(true);
  return <ServerStatusRows state={state} />;
}

function ServerLogsTab({ projectId, fixedSource }: { projectId?: string; fixedSource?: 'server' | 'project' }) {
  const [pickedSource, setSource] = useState<'server' | 'project'>(fixedSource ?? 'server');
  const source = fixedSource ?? pickedSource;
  const [lines, setLines] = useState<string[]>([]);
  const [label, setLabel] = useState<string>(() => (source === 'server' ? 'relay-server' : 'project · relay.log'));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState(true);
  const [copied, setCopied] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    try {
      const qs = new URLSearchParams({ source, lines: '250' });
      if (source === 'project' && projectId) {
        qs.set('projectId', projectId);
      }
      const res = await fetch(`/api/logs?${qs.toString()}`, { cache: 'no-store' });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; lines?: string[]; projectName?: string; error?: string };
      if (seq !== loadSeqRef.current) {
        return;
      }
      if (!res.ok || !data.ok) {
        setError(data.error || `Failed to load logs (HTTP ${res.status})`);
        return;
      }
      setError(null);
      setLines(Array.isArray(data.lines) ? data.lines : []);
      setLabel(source === 'server' ? 'relay-server' : `${data.projectName ?? 'project'} · relay.log`);
    } catch (err) {
      if (seq === loadSeqRef.current) {
        setError(err instanceof Error ? err.message : 'Could not reach server.');
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [source, projectId]);

  const [filterWarn, setFilterWarn] = useState(false);

  useEffect(() => {
    setLoading(true);
    setLabel(source === 'server' ? 'relay-server (live)' : 'project · relay.log');
    const sub = live ? hostAdapter().subscribeLogs : undefined;
    if (sub) {
      setError(null);
      const off = sub({ source, projectId, lines: 250 }, (chunk) => {
        setLoading(false);
        if (chunk.kind === 'snapshot') {
          setLines(chunk.lines);
        } else if (chunk.lines.length) {
          setLines((prev) => [...prev, ...chunk.lines].slice(-500));
        }
      });
      return () => {
        loadSeqRef.current += 1;
        off?.();
      };
    }
    void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [live, source, projectId, load]);

  useEffect(() => {
    if (preRef.current && live) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [lines, live]);

  const shownLines = filterWarn ? lines.filter((l) => /\[warn\]|\[error\]|\berror\b|\bfail/i.test(l)) : lines;

  const copy = () => {
    const text = shownLines.join('\n');
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      });
    }
  };

  // (Approach B: what to show and how on one bar that wraps, the log below it with nothing sideways, then which log it is)
  return (
    <div className="k-stack rl-logs-wrap gs-logs">
      <div className="k-line rl-logs-bar">
        {!fixedSource ? (
          <div className="k-seg" role="group" aria-label="Log source">
            <button type="button" className="k-seg-b" aria-pressed={source === 'server'} onClick={() => setSource('server')}>
              Server
            </button>
            <button type="button" className="k-seg-b" aria-pressed={source === 'project'} onClick={() => setSource('project')}>
              Project engine
            </button>
          </div>
        ) : null}
        <div className="k-seg" role="group" aria-label="Log level filter">
          <button type="button" className="k-seg-b" aria-pressed={!filterWarn} onClick={() => setFilterWarn(false)}>
            Everything
          </button>
          <button type="button" className="k-seg-b" aria-pressed={filterWarn} onClick={() => setFilterWarn(true)}>
            Warnings and errors
          </button>
        </div>
        <span className="k-grow" />
        <label className="k-line gs-live">
          <Switch label="Live" on={live} onChange={setLive} />
          <span>Live</span>
        </label>
        <Button onClick={() => void load()}>Refresh</Button>
        <Button disabled={!shownLines.length} onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {error ? <p className="k-box k-box-bad">{error}</p> : null}
      <pre ref={preRef} className="rl-srv-logs">
        {loading && !shownLines.length ? 'Loading logs…' : shownLines.length ? shownLines.join('\n') : 'No matching log lines.'}
      </pre>
      <span className="gs-logs-src">
        {label} · {shownLines.length} {shownLines.length === 1 ? 'line' : 'lines'}
      </span>
    </div>
  );
}

function StagedUploadsRow({ projectId, now }: { projectId: string; now: number }) {
  const [files, setFiles] = useState<StagedUploadInfo[] | null>(null);
  const [totalBytes, setTotalBytes] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const mountedRef = useRef(true);

  const load = useCallback(async () => {
    const res = await listStagedUploads(projectId);
    if (mountedRef.current && res.ok) {
      setFiles(res.files);
      setTotalBytes(res.totalBytes);
    }
  }, [projectId]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  const removeOne = async (uploadId: string) => {
    setBusyId(uploadId);
    await deleteStagedUpload(projectId, uploadId);
    await load();
    setBusyId(null);
  };

  const clearAll = async () => {
    if (!files?.length) {
      return;
    }
    setBusyId('*');
    for (const file of files) {
      await deleteStagedUpload(projectId, file.uploadId);
    }
    await load();
    setBusyId(null);
  };

  const count = files?.length ?? 0;
  const help =
    files === null
      ? 'Checking staged uploads…'
      : count === 0
        ? 'No uploaded files staged for this project. Uploads are kept for 14 days so agents can inspect or copy them.'
        : `${count} staged file${count === 1 ? '' : 's'} (${formatBytes(totalBytes)}). Kept for 14 days or until deleted.`;

  return (
    <FieldRow name="Staged uploads" help={help}>
      <div className="ps-ctl">
        <div className="k-line">
          {count > 0 ? (
            <>
              <Button variant="quiet" size="sm" onClick={() => setExpanded((open) => !open)}>
                {expanded ? 'Hide files' : 'Manage'}
              </Button>
              <Button variant="quiet" size="sm" disabled={busyId !== null} onClick={() => void clearAll()}>
                {busyId === '*' ? 'Clearing…' : 'Clear all'}
              </Button>
            </>
          ) : null}
        </div>
        {expanded && files && files.length > 0 ? (
          <div className="rl-up-mgr">
            {files.map((file) => (
              <div key={file.uploadId} className="rl-up-mgr-row">
                <span className="rl-up-name" title={file.path}>
                  {file.name}
                </span>
                <span className="k-grow" />
                <span className="rl-muted rl-up-mgr-meta">
                  {formatBytes(file.size)} · {agoOf(file.createdAt, now)}
                </span>
                <Button variant="quiet" size="sm" disabled={busyId !== null} onClick={() => void removeOne(file.uploadId)}>
                  {busyId === file.uploadId ? 'Deleting…' : 'Delete'}
                </Button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </FieldRow>
  );
}

type AppPrefs = { startAtLogin: boolean; notify: boolean; notifyEvents?: NotificationEventPrefs; newCore?: boolean };

function useAppPrefs(bridge: Bridge, projectId?: string) {
  const feedback = useFeedback();
  const [appPrefs, setAppPrefs] = useState<AppPrefs | null | undefined>(undefined);
  const scopeSeqRef = useRef(0);
  const readSeqRef = useRef(0);
  const readPrefs = useCallback(() => {
    const scopeSeq = scopeSeqRef.current;
    const readSeq = ++readSeqRef.current;
    void bridge.host('host.app.get', {}).then((answer) => {
      if (scopeSeq === scopeSeqRef.current && readSeq === readSeqRef.current && answer.ok) {
        setAppPrefs(answer.value);
      }
    });
  }, [bridge]);
  useEffect(() => {
    const scopeSeq = ++scopeSeqRef.current;
    const readSeq = ++readSeqRef.current;
    setAppPrefs(undefined);
    feedback.clear();
    void bridge.host('host.app.get', {}).then((answer) => {
      if (scopeSeq === scopeSeqRef.current && readSeq === readSeqRef.current && answer.ok) {
        setAppPrefs(answer.value);
      }
    });
    return () => {
      scopeSeqRef.current += 1;
      readSeqRef.current += 1;
    };
  }, [bridge, projectId]);
  // (the new core is turned on or off only once the owner has agreed to what it does, in a dialog: the switch shows what was really set)
  const choosePref = (key: 'startAtLogin' | 'notify' | 'newCore', on: boolean) => {
    const scopeSeq = scopeSeqRef.current;
    feedback.clear();
    if (key === 'newCore') {
      void bridge.host('host.app.set', { [key]: on }).then((answer) => {
        if (scopeSeq !== scopeSeqRef.current) {
          return;
        }
        if (answer.ok && answer.value.problem) {
          feedback.fail(answer.value.problem);
        } else if (!answer.ok) {
          feedback.fail(answer.error?.issues?.[0] ?? 'Could not save setting.');
        } else {
          feedback.clear();
        }
        readPrefs();
      });
      return;
    }
    readSeqRef.current += 1;
    setAppPrefs((now) => (now ? { ...now, [key]: on } : now));
    void bridge.host('host.app.set', { [key]: on }).then((answer) => {
      if (scopeSeq !== scopeSeqRef.current) {
        return;
      }
      const problem = !answer.ok ? (answer.error?.issues?.[0] ?? 'Could not save setting.') : answer.value?.problem;
      if (problem) {
        feedback.fail(problem);
        readPrefs();
      } else {
        feedback.clear();
      }
    });
  };
  const chooseNotifyEvent = (event: NotificationEvent, on: boolean) => {
    const scopeSeq = scopeSeqRef.current;
    feedback.clear();
    readSeqRef.current += 1;
    setAppPrefs((now) =>
      now
        ? {
            ...now,
            notifyEvents: { ...normalizeNotificationPrefs(now.notifyEvents), [event]: on },
          }
        : now,
    );
    void bridge.host('host.app.set', { notifyEvents: { [event]: on } }).then((answer) => {
      if (scopeSeq !== scopeSeqRef.current) {
        return;
      }
      const problem = !answer.ok ? (answer.error?.issues?.[0] ?? 'Could not save notification setting.') : answer.value?.problem;
      if (problem) {
        feedback.fail(problem);
        readPrefs();
      } else {
        feedback.clear();
      }
    });
  };
  return { appPrefs, choosePref, chooseNotifyEvent, feedback };
}

function useThemePref(bridge: Bridge) {
  // The app's theme: undefined until it has been read, null inside VS Code, whose own theme decides. General is left out
  // only when there is none to pick, never while it is being read (the engine may still be starting)
  const [theme, setTheme] = useState<Theme | null | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    void bridge.host('host.theme.get', {}).then((answer) => {
      if (!cancelled && answer.ok) {
        setTheme(answer.value.theme);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [bridge]);
  const chooseTheme = (value: Theme) => (setTheme(value), bridge.host('host.theme.set', { theme: value }));
  return { theme, chooseTheme };
}

function SetupBanner({ setup, onSetupFix, onSetupHide }: { setup: ProjectSetup | undefined; onSetupFix(id: string): void; onSetupHide(): void }) {
  const todo = setup?.root ? setup.items.filter((item) => item.state === 'todo') : [];
  if (!todo.length) {
    return null;
  }
  return (
    <>
      <Label end={<b>{todo.length}</b>}>Left to set up in this project</Label>
      {todo.map((item) => (
        <Box key={item.id}>
          <b>{item.title}</b>
          <span className="rl-muted">{item.detail}</span>
          <div className="k-line">
            {item.actions.slice(0, 2).map((action, index) => (
              <Button key={action.id} variant={index === 0 ? 'primary' : 'secondary'} onClick={() => onSetupFix(action.id)}>
                {action.label}
              </Button>
            ))}
          </div>
        </Box>
      ))}
      {!setup?.hidden ? (
        <div className="k-line">
          <Button variant="link" onClick={onSetupHide}>
            Not now: stop counting these
          </Button>
        </div>
      ) : null}
    </>
  );
}

function HealthFindings({ health, onCopyHealth, onClearHealth, emptyWhenNone }: { health: HealthReport | undefined; onCopyHealth(): void; onClearHealth(): void; emptyWhenNone?: boolean }) {
  if (!health?.now.length) {
    if (!emptyWhenNone) {
      return null;
    }
    return <Empty>{health === undefined ? 'Reading…' : 'Nothing noticed — Relay looks healthy.'}</Empty>;
  }
  // (Approach B: one hairline row a finding, said in words; where it was seen is behind "Details")
  return (
    <>
      <Label end={<b>{health.now.length}</b>}>Relay noticed about itself</Label>
      <div className="ps-list gs-health">
        {health.now.map((finding) => (
          <div key={`${finding.kind}:${finding.ids.join(',')}`} className="gs-finding">
            <StatusDot tone={finding.severity === 'problem' ? 'bad' : 'needs'} />
            <div className="gs-finding-b">
              <b>{finding.what}</b>
              <span>{finding.count > 1 ? `${finding.count} times · kept on this computer only` : 'Kept on this computer only'}</span>
              {finding.ids.length ? (
                <Disclosure label="Details">
                  <p className="ps-more">{finding.ids.join(', ')}</p>
                </Disclosure>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      <div className="k-line gs-actions">
        <Button onClick={onCopyHealth}>Copy report</Button>
        <Button variant="link" onClick={onClearHealth}>
          Dismiss
        </Button>
      </div>
    </>
  );
}

/** The four app themes, each previewed by its own swatch card (`gs-sw`, coloured in app.css). */
const THEMES: { value: Theme; label: string }[] = [
  { value: 'original', label: 'Original' },
  { value: 'graphite', label: 'Graphite' },
  { value: 'midnight', label: 'Midnight' },
  { value: 'carbon', label: 'Carbon' },
];

/** Global Settings › General's rows (Approach B hairline `field` rows); the caller puts them in `FieldRows`. */
function GlobalGeneralRows({ hasServerStatus, serverStatus, theme, appPrefs, onChooseTheme, onTogglePref }: { hasServerStatus: boolean; serverStatus?: ReturnType<typeof useServerStatus>; theme: Theme | null | undefined; appPrefs: AppPrefs | null | undefined; onChooseTheme(value: Theme): void; onTogglePref(key: 'startAtLogin', on: boolean): void }) {
  return (
    <>
      {theme ? (
        <FieldRow name="Theme" help="Four dark themes; changes at once">
          <div className="gs-swgrid" role="group" aria-label="Theme">
            {THEMES.map(({ value, label }) => (
              <button key={value} type="button" className="gs-sw" data-preview={value} aria-pressed={theme === value} onClick={() => onChooseTheme(value)}>
                <span className="gs-sw-p" aria-hidden="true">
                  <i />
                  <b>
                    <span />
                    <span />
                    <span />
                  </b>
                </span>
                <span className="gs-sw-n">{label}</span>
              </button>
            ))}
          </div>
        </FieldRow>
      ) : null}
      {hasServerStatus ? (
        serverStatus ? (
          <ServerStatusRows state={serverStatus} />
        ) : (
          <ServerStatusRow />
        )
      ) : appPrefs ? (
        <FieldRow name="Start Relay when you log in" help="Relay waits in the menu bar, so agents can carry on with work cut off when the Mac last stopped.">
          <Switch label="Start at log-in" on={appPrefs.startAtLogin} onChange={(on) => onTogglePref('startAtLogin', on)} />
        </FieldRow>
      ) : null}
    </>
  );
}

type TierName = 'fast' | 'standard' | 'deep';
/** The three global model tiers, fastest first, as Settings names them. */
export const TIER_ROWS: { tier: TierName; label: string }[] = [
  { tier: 'fast', label: 'Fast / Low' },
  { tier: 'standard', label: 'Standard / Medium' },
  { tier: 'deep', label: 'Deep / High' },
];

/**
 * A tier entry as it is written ("Claude Code/haiku"): its AI tool (one set up, else up to the first "/") and model.
 * An entry written by hand with no "/" names no AI tool: it is all model.
 */
export function tierEntryOf(entry: string, runners: string[]): { runner: string; model: string } {
  const runner = runners.find((candidate) => entry.startsWith(`${candidate}/`)) ?? (entry.includes('/') ? entry.slice(0, entry.indexOf('/')) : undefined);
  return runner === undefined ? { runner: '', model: entry } : { runner, model: entry.slice(runner.length + 1) };
}

/** Whether a pool already holds an entry, as the settings compare them (`parseTierPool`: trimmed, any case). */
export function poolHas(pool: string[], entry: string): boolean {
  const wanted = entry.trim().toLowerCase();
  return pool.some((item) => item.trim().toLowerCase() === wanted);
}

/** A pool with one entry moved up (-1) or down (+1); out of range, the pool as it was. */
export function movedInPool(pool: string[], index: number, by: -1 | 1): string[] {
  const to = index + by;
  if (to < 0 || to >= pool.length) {
    return pool;
  }
  const next = [...pool];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

/** The tiers as the host answered them, or null when the answer is not the tiers (an older host, a stand-in). */
function tiersOf(value: unknown): ModelTiersView | null {
  const given = value as Partial<ModelTiersView> | null | undefined;
  if (!given || !TIER_ROWS.every(({ tier }) => Array.isArray(given[tier]) && given[tier].every((entry) => typeof entry === 'string'))) {
    return null;
  }
  return given as ModelTiersView;
}

/**
 * Global Settings › General › Model tiers: the Fast, Standard and Deep tiers, each an ordered pool of "Tool/model"
 * picked from the AI tools that are set up. Every change is saved at once (`host.tiers.set`); a problem is said here
 * and the tiers are read again as they really are.
 */
export function ModelTiersEditor({ bridge }: { bridge: Bridge }) {
  const team = useTeam(bridge);
  // (models are picked here: they are read if the last reading is old)
  useWantModels(bridge);
  const feedback = useFeedback();
  const [tiers, setTiers] = useState<ModelTiersView | null | undefined>(undefined);
  const [drafts, setDrafts] = useState<Partial<Record<TierName, { runner: string; model: string }>>>({});
  const seqRef = useRef(0);
  const read = useCallback(() => {
    const seq = ++seqRef.current;
    void bridge.host('host.tiers.get', {}).then((answer) => {
      if (seq === seqRef.current) {
        setTiers(answer.ok ? tiersOf(answer.value) : null);
      }
    });
  }, [bridge]);
  useEffect(() => {
    read();
    return () => {
      seqRef.current += 1;
    };
  }, [read]);
  if (!tiers) {
    return null;
  }
  const runners = team?.runners ?? [];
  const catalog = team?.catalog ?? {};
  const save = (tier: TierName, next: string[]) => {
    const seq = ++seqRef.current;
    feedback.clear();
    setTiers({ ...tiers, [tier]: next });
    void bridge.host('host.tiers.set', { [tier]: next }).then((answer) => {
      const problem = !answer.ok ? (answer.error?.issues?.[0] ?? 'Could not save the model tiers.') : answer.value.problem;
      if (problem) {
        feedback.fail(problem);
        read();
      } else if (seq === seqRef.current) {
        // (saved: the tiers are read again as the host keeps them, trimmed and each entry once)
        feedback.clear();
        read();
      }
    });
  };
  // (Approach B: the tiers decide what every agent runs on, so they stay in view: one hairline row a tier, its pool in order)
  return (
    <div className="k-stack gs-tiers">
      <Label>Model tiers</Label>
      <Hint>Each tier is tried in order: when the first runs out of usage, the next takes over. Agents choose their tier on their own page.</Hint>
      <FieldRows>
        {TIER_ROWS.map(({ tier, label }) => {
          const pool = tiers[tier];
          const draft = drafts[tier] ?? { runner: runners[0] ?? '', model: '' };
          const entry = `${draft.runner}/${draft.model.trim()}`;
          const setDraft = (change: Partial<{ runner: string; model: string }>) => setDrafts((old) => ({ ...old, [tier]: { ...draft, ...change } }));
          return (
            <FieldRow key={tier} name={label} help={pool.length ? `${pool.length} in order, first tried first` : undefined}>
              <section className="ps-ctl gs-tier" aria-label={label}>
                {pool.length ? (
                  <div className="ps-list">
                    {pool.map((item, index) => {
                      const { runner, model } = tierEntryOf(item, runners);
                      const sub = !runner ? 'Names no AI tool' : runners.length && !runners.includes(runner) ? `${runner} is not set up` : undefined;
                      return (
                        <div key={`${index}:${item}`} className="ps-item gs-entry">
                          <Num>{index + 1}</Num>
                          <span className="gs-entry-t">
                            <b>{runner ? `${runner} · ${modelName(catalog, runner, model)}` : model}</b>
                            {sub ? <span>{sub}</span> : null}
                          </span>
                          <span className="k-seg" role="group" aria-label={`${label}: ${item}`}>
                            <button type="button" aria-label={`Move ${item} up`} title="Move up" disabled={index === 0} onClick={() => save(tier, movedInPool(pool, index, -1))}>
                              <span className="codicon codicon-arrow-up" aria-hidden="true" />
                            </button>
                            <button type="button" aria-label={`Move ${item} down`} title="Move down" disabled={index === pool.length - 1} onClick={() => save(tier, movedInPool(pool, index, 1))}>
                              <span className="codicon codicon-arrow-down" aria-hidden="true" />
                            </button>
                            <button type="button" aria-label={`Remove ${item}`} title="Remove" onClick={() => save(tier, pool.filter((_, at) => at !== index))}>
                              <span className="codicon codicon-close" aria-hidden="true" />
                            </button>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <Hint>Not set: agents on this tier run on their own model.</Hint>
                )}
                {runners.length ? (
                  <div className="k-line gs-add">
                    <Select label={`${label}: AI tool to add`} value={draft.runner} onChange={(runner) => setDraft({ runner, model: '' })} options={runners.map((runner) => ({ value: runner, label: runner }))} />
                    <Choice label={`${label}: model to add`} value={draft.model} options={catalog[draft.runner]?.models ?? []} empty="Choose a model…" onChange={(model) => setDraft({ model })} />
                    <span className="k-seg" role="group" aria-label={`${label}: add`}>
                      <button
                        type="button"
                        disabled={!draft.runner || !draft.model.trim() || poolHas(pool, entry)}
                        onClick={() => {
                          setDrafts((old) => ({ ...old, [tier]: { runner: draft.runner, model: '' } }));
                          save(tier, [...pool, entry]);
                        }}
                      >
                        <span className="codicon codicon-add" aria-hidden="true" /> Add
                      </button>
                    </span>
                  </div>
                ) : (
                  <Hint>{team ? 'No AI tool is set up yet. See Subscriptions.' : 'Reading your AI tools…'}</Hint>
                )}
              </section>
            </FieldRow>
          );
        })}
      </FieldRows>
      <Feedback said={feedback.said} />
    </div>
  );
}

type WebPushSnapshot = {
  supported: boolean;
  subscribed: boolean;
  permission: NotificationPermission | 'unsupported';
};

function readBrowserPermission(fallback: NotificationPermission | 'unsupported'): NotificationPermission | 'unsupported' {
  if (typeof Notification !== 'undefined' && typeof Notification.permission === 'string') {
    return Notification.permission;
  }
  return fallback;
}

async function showLocalBrowserNotification(): Promise<boolean> {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return false;
  }
  const title = 'Relay · Test notification';
  const body = 'Notifications are working on this device.';
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, {
          body,
          icon: '/resources/icon-192.png',
          tag: 'relay:test',
          data: { url: '/settings/notifications' },
        });
        return true;
      }
    } catch {
      // Fall back to window.Notification
    }
  }
  try {
    new Notification(title, { body, tag: 'relay:test' });
    return true;
  } catch {
    return false;
  }
}

function NotificationsTab({
  appPrefs,
  feedback,
  onToggleNotify,
  onToggleEvent,
}: {
  appPrefs: AppPrefs;
  feedback: ReturnType<typeof useFeedback>;
  onToggleNotify(on: boolean): void;
  onToggleEvent(event: NotificationEvent, on: boolean): void;
}) {
  const caps = hostCapabilities();
  const desktop = typeof window !== 'undefined'
    ? (window as unknown as { relayDesktop?: { notify?(payload: { title: string; body: string; url?: string }): void } }).relayDesktop
    : undefined;
  const hasDesktopNotify = typeof desktop?.notify === 'function';
  const showWebPush = caps.isWeb && !hasDesktopNotify;
  const [pushState, setPushState] = useState<WebPushSnapshot | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNote, setPushNote] = useState<string | undefined>();
  const [testingPush, setTestingPush] = useState(false);
  const mountedRef = useRef(true);

  const refreshPushState = useCallback(async () => {
    if (hasDesktopNotify) {
      if (mountedRef.current) {
        setPushState({ supported: false, subscribed: false, permission: readBrowserPermission('granted') });
      }
      return;
    }
    const next = await getWebPushState();
    if (mountedRef.current) {
      setPushState({
        supported: next.supported,
        subscribed: next.subscribed,
        permission: readBrowserPermission(next.permission),
      });
    }
  }, [hasDesktopNotify]);

  useEffect(() => {
    mountedRef.current = true;
    void refreshPushState();
    return () => {
      mountedRef.current = false;
    };
  }, [refreshPushState]);

  const togglePush = async () => {
    if (!pushState || pushBusy) {
      return;
    }
    setPushBusy(true);
    setPushNote(undefined);
    feedback.clear();
    try {
      if (pushState.subscribed) {
        const res = await unsubscribeWebPush();
        if (!mountedRef.current) {
          return;
        }
        await refreshPushState();
        if (!mountedRef.current) {
          return;
        }
        if (res.ok) {
          setPushNote(res.message ?? 'Push notifications disabled on this device.');
        } else {
          setPushNote(res.message ?? 'Could not disable push notifications.');
        }
      } else {
        const res = await subscribeWebPush();
        if (!mountedRef.current) {
          return;
        }
        await refreshPushState();
        if (!mountedRef.current) {
          return;
        }
        setPushNote(res.ok ? 'Push notifications enabled on this device.' : (res.message ?? 'Could not enable push notifications.'));
      }
    } catch (err) {
      if (mountedRef.current) {
        setPushNote(err instanceof Error ? err.message : 'Could not update push notifications.');
      }
    } finally {
      if (mountedRef.current) {
        setPushBusy(false);
      }
    }
  };

  const requestBrowserPermission = async () => {
    if (pushBusy || typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') {
      return;
    }
    setPushBusy(true);
    setPushNote(undefined);
    feedback.clear();
    try {
      const permission = await Notification.requestPermission();
      if (!mountedRef.current) {
        return;
      }
      setPushState((prev) => (prev ? { ...prev, permission } : { supported: false, subscribed: false, permission }));
      setPushNote(
        permission === 'granted'
          ? 'Browser notifications allowed on this device.'
          : 'Notification permission was not granted.',
      );
    } catch (err) {
      if (mountedRef.current) {
        setPushNote(err instanceof Error ? err.message : 'Could not request notification permission.');
      }
    } finally {
      if (mountedRef.current) {
        setPushBusy(false);
      }
    }
  };

  const sendTestNotification = async () => {
    if (testingPush) {
      return;
    }
    setTestingPush(true);
    feedback.clear();
    try {
      if (caps.isWeb) {
        let serverDelivered = false;
        let serverMessage: string | undefined;
        try {
          const res = await fetch('/api/push/test', {
            method: 'POST',
            headers: { 'X-Relay-Action': '1' },
          });
          const data = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
          serverMessage = data.message;
          serverDelivered = Boolean(res.ok && data.ok);
        } catch (err) {
          serverMessage = err instanceof Error ? err.message : 'Could not reach server to send test notification.';
        }

        let localDelivered = false;
        if (hasDesktopNotify) {
          desktop!.notify!({
            title: 'Relay · Test notification',
            body: 'Notifications are working on this device.',
            url: '/settings/notifications',
          });
          localDelivered = true;
        } else if (!pushState?.subscribed) {
          localDelivered = await showLocalBrowserNotification();
        }

        if (mountedRef.current) {
          if (serverDelivered && localDelivered) {
            feedback.done(
              hasDesktopNotify
                ? (serverMessage ? `${serverMessage} Also sent on this device.` : 'Sent test notification.')
                : (serverMessage ? `${serverMessage} Also sent local browser notification.` : 'Sent local browser test notification.'),
            );
          } else if (serverDelivered) {
            feedback.done(serverMessage || 'Sent test notification.');
          } else if (localDelivered) {
            feedback.done(hasDesktopNotify ? 'Sent test notification on this device.' : 'Sent local browser test notification.');
          } else {
            feedback.fail(serverMessage || 'Could not send test notification.');
          }
        }
        return;
      }

      if (hasDesktopNotify) {
        desktop!.notify!({
          title: 'Relay · Test notification',
          body: 'Notifications are working on this device.',
          url: '/settings/notifications',
        });
        if (mountedRef.current) {
          feedback.done('Sent test notification.');
        }
        return;
      }
      if (typeof Notification !== 'undefined') {
        if (Notification.permission === 'default' && typeof Notification.requestPermission === 'function') {
          const nextPerm = await Notification.requestPermission();
          if (mountedRef.current) {
            setPushState((prev) => (prev ? { ...prev, permission: nextPerm } : prev));
          }
        }
        if (await showLocalBrowserNotification()) {
          if (mountedRef.current) {
            feedback.done('Sent test notification.');
          }
          return;
        }
      }
      if (mountedRef.current) {
        feedback.fail('Notifications are not permitted on this device.');
      }
    } finally {
      if (mountedRef.current) {
        setTestingPush(false);
      }
    }
  };

  const masterEnabled = appPrefs.notify;
  const eventPrefs = normalizeNotificationPrefs(appPrefs.notifyEvents);
  const permission = pushState ? readBrowserPermission(pushState.permission) : 'unsupported';

  const deviceStatusHelp = (() => {
    if (pushNote) {
      return pushNote;
    }
    if (hasDesktopNotify) {
      return masterEnabled
        ? 'Desktop notifications are active on this device.'
        : 'Turn on Notifications above to receive desktop alerts.';
    }
    if (!pushState) {
      return 'Checking browser notification status…';
    }
    if (pushState.supported) {
      if (pushState.subscribed) {
        return 'Subscribed on this device · browser permission granted.';
      }
      if (permission === 'denied') {
        return 'Blocked in browser settings. Allow notifications for this site in your browser to enable Web Push.';
      }
      if (permission === 'granted') {
        return 'Browser permission granted, but Web Push is not subscribed on this device yet.';
      }
      return 'Not enabled on this device yet. Enable Web Push to receive alerts even when Relay is closed.';
    }
    if (showWebPush) {
      if (permission === 'granted') {
        return 'Browser permission granted. Background Web Push is not supported in this browser.';
      }
      if (permission === 'denied') {
        return 'Blocked in browser settings and Web Push is not supported in this browser.';
      }
      if (permission === 'default') {
        return 'Background Web Push is not supported in this browser, but foreground browser notifications can be enabled.';
      }
      return 'Web Push is not supported in this browser (install Relay as an app or open over HTTPS).';
    }
    if (permission === 'denied') {
      return 'Notifications are blocked for Relay in your system settings.';
    }
    return masterEnabled ? 'Desktop notifications are active on this device.' : 'Turn on Notifications above to receive desktop alerts.';
  })();

  return (
    <div className="k-stack rl-narrowcol gs-notify">
      <div className="gs-master">
        <div className="fl">
          <b>Notifications</b>
          <span>{masterEnabled ? 'On this device, from every project. Choose which events alert you below.' : 'Paused across every event and project.'}</span>
        </div>
        <Switch label="Notifications" on={masterEnabled} onChange={onToggleNotify} />
      </div>
      <FieldRows>
        <FieldRow name={showWebPush ? 'Push notifications (this device)' : 'This device'} help={deviceStatusHelp}>
          <div className="ps-ctl">
            {hasDesktopNotify ? (
              <Chip tone={masterEnabled ? 'done' : 'quiet'}>{masterEnabled ? 'Active' : 'Paused'}</Chip>
            ) : !pushState ? (
              <Spinner label="Checking" />
            ) : showWebPush && pushState.supported ? (
              <Button variant={pushState.subscribed ? 'secondary' : 'primary'} disabled={pushBusy} onClick={() => void togglePush()}>
                {pushBusy ? (pushState.subscribed ? 'Disabling…' : 'Enabling…') : pushState.subscribed ? 'Disable on this device' : 'Enable on this device'}
              </Button>
            ) : showWebPush && permission === 'default' && typeof Notification !== 'undefined' && typeof Notification.requestPermission === 'function' ? (
              <Button variant="primary" disabled={pushBusy} onClick={() => void requestBrowserPermission()}>
                {pushBusy ? 'Enabling…' : 'Enable in browser'}
              </Button>
            ) : showWebPush ? (
              <Chip tone={permission === 'granted' ? 'done' : permission === 'denied' ? 'bad' : 'quiet'}>
                {permission === 'granted' ? 'Allowed' : permission === 'denied' ? 'Blocked' : 'Unavailable'}
              </Chip>
            ) : (
              <Chip tone={permission === 'denied' ? 'bad' : masterEnabled ? 'done' : 'quiet'}>
                {permission === 'denied' ? 'Blocked' : masterEnabled ? 'Active' : 'Paused'}
              </Chip>
            )}
          </div>
        </FieldRow>
        <FieldRow name="Test notification" help="Checks this device can show Relay’s notifications right now.">
          <div className="ps-ctl">
            <Button disabled={testingPush} onClick={() => void sendTestNotification()}>
              {testingPush ? 'Sending…' : 'Send test notification'}
            </Button>
          </div>
        </FieldRow>
      </FieldRows>
      <Feedback said={feedback.said} />
      {NOTIFICATION_GROUPS.map((group) => {
        const events = NOTIFICATION_EVENTS.filter((ev) => ev.group === group.id);
        return (
          <div
            key={group.id}
            className={masterEnabled ? 'gs-ngroup' : 'gs-ngroup is-off'}
            aria-disabled={!masterEnabled || undefined}
            inert={!masterEnabled || undefined}
          >
            <Label end={!masterEnabled ? <span className="rl-muted">Paused</span> : undefined}>{group.label}</Label>
            <Hint>{group.description}</Hint>
            <FieldRows>
              {events.map((ev) => (
                <FieldRow key={ev.key} name={ev.label} help={ev.description}>
                  <Switch
                    label={ev.label}
                    on={eventPrefs[ev.key]}
                    onChange={(on) => {
                      if (!masterEnabled) {
                        return;
                      }
                      onToggleEvent(ev.key, on);
                    }}
                  />
                </FieldRow>
              ))}
            </FieldRows>
          </div>
        );
      })}
    </div>
  );
}

function ProjectGeneralRows({ core, now, projectId, usesBrowserFileUpload, appPrefs, onToggleNewCore, onBaseline, onRemove }: { core?: CoreView; now: number; projectId?: string; usesBrowserFileUpload: boolean; appPrefs: AppPrefs | null | undefined; onToggleNewCore(on: boolean): void; onBaseline(what: 'run' | 'fix'): void; onRemove?(): void }) {
  return (
    <>
      {appPrefs && typeof appPrefs.newCore === 'boolean' ? (
        // (for this project only: docs/plans/relay-core.md. Off, the project is built and merged as before)
        <FieldRow name="Relay’s new core" help="For this project only">
          <div className="ps-ctl">
            <Switch label="Relay’s new core" on={appPrefs.newCore} onChange={onToggleNewCore} />
            <Disclosure label="What it does">
              <p className="ps-more">On: every change is built in a copy, only Relay’s merge writes to the project folder, and nothing is built until the project installs and its tests run in a fresh copy.</p>
            </Disclosure>
          </div>
        </FieldRow>
      ) : null}
      {appPrefs?.newCore || core?.switching ? <ReadyRow core={core} now={now} onDo={onBaseline} field /> : null}
      {usesBrowserFileUpload && projectId ? <StagedUploadsRow key={projectId} projectId={projectId} now={now} /> : null}
      {appPrefs && onRemove ? (
        // (rare, and it cannot be undone from here: the button waits behind Show)
        <FieldRow name="Remove this project from Relay" help="Rare. Its folder isn’t touched">
          <div className="ps-ctl">
            <Disclosure label="Show" openLabel="Hide">
              <div className="ps-more">
                <p>Its chats, roadmap and records are kept: adding the folder again brings them back.</p>
                <div className="k-line">
                  <Button variant="danger" onClick={onRemove}>
                    Remove…
                  </Button>
                </div>
              </div>
            </Disclosure>
          </div>
        </FieldRow>
      ) : null}
    </>
  );
}

function ApprovalsTab({ bridge, initialApprovals }: { bridge: Bridge; initialApprovals?: { leaving?: HostResult<'host.release.settings'>; editingRegistry?: boolean } }) {
  // How work leaves Relay, for this project: release by itself, pull requests in place of merging, and how it is released
  const [leaving, setLeaving] = useState<HostResult<'host.release.settings'> | undefined>(initialApprovals?.leaving);
  const [leavingSaid, setLeavingSaid] = useState<{ pullRequests?: string; recipe?: string }>({});
  const initialRegistryDraft = (() => {
    const saved = initialApprovals?.leaving?.saved;
    const suggested = initialApprovals?.leaving?.suggestion;
    return saved?.kind === 'registry' ? saved : suggested?.kind === 'registry' ? suggested : undefined;
  })();
  const [editingRegistry, setEditingRegistry] = useState(Boolean(initialApprovals?.editingRegistry));
  const [regHost, setRegHost] = useState(initialRegistryDraft?.registry ?? '');
  const [regImage, setRegImage] = useState(initialRegistryDraft?.image ?? '');
  const [regDockerfile, setRegDockerfile] = useState(initialRegistryDraft?.dockerfile ?? 'Dockerfile');
  const [savingRegistry, setSavingRegistry] = useState(false);
  const [registryError, setRegistryError] = useState<string | undefined>();
  const mountedRef = useRef(true);
  const readLeaving = useCallback(() => {
    void bridge.host('host.release.settings', {}).then((answer) => {
      if (mountedRef.current && answer.ok) {
        setLeaving(answer.value);
      }
    });
  }, [bridge]);
  useEffect(() => {
    mountedRef.current = true;
    readLeaving();
    return () => {
      mountedRef.current = false;
    };
  }, [readLeaving]);
  const setLeave = (change: { byItself?: boolean; pullRequests?: boolean }) =>
    void bridge.host('host.release.set', change).then((answer) => {
      // (pull requests cannot be turned on without gh, signed in: said under the switch, which stays off)
      setLeavingSaid((now) => ({ ...now, pullRequests: answer.ok ? (answer.value.problem ?? undefined) : 'It could not be saved.' }));
      readLeaving();
    });
  const setRecipe = (action: 'releaseFound' | 'releaseTag' | 'releaseOther' | 'releaseNone') => {
    setEditingRegistry(false);
    setRegistryError(undefined);
    void bridge.host('host.release.recipe', { action }).then((answer) => {
      setLeavingSaid((now) => ({ ...now, recipe: answer.ok ? (answer.value.problem ?? answer.value.said ?? undefined) : 'It could not be saved.' }));
      readLeaving();
    });
  };
  const savedRecipe = leaving?.saved ?? null;
  const suggestedRecipe = leaving?.suggestion ?? null;
  const savedRegistry = savedRecipe?.kind === 'registry' ? savedRecipe : undefined;
  const openRegistryEditor = () => {
    const source = savedRecipe?.kind === 'registry' ? savedRecipe : suggestedRecipe?.kind === 'registry' ? suggestedRecipe : undefined;
    setRegHost(source?.registry ?? '');
    setRegImage(source?.image ?? '');
    setRegDockerfile(source?.dockerfile ?? 'Dockerfile');
    setRegistryError(undefined);
    setEditingRegistry(true);
  };
  const saveRegistry = () => {
    if (savingRegistry) {
      return;
    }
    const registry = regHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const image = regImage.trim().replace(/^\/+|\/+$/g, '');
    const dockerfile = regDockerfile.trim();
    if (!registry || !image) {
      setRegistryError('Enter both a registry host (e.g. 10.99.0.1:5000) and an image name (e.g. shepless/my-app).');
      return;
    }
    setSavingRegistry(true);
    setRegistryError(undefined);
    void bridge
      .host('host.release.recipe', {
        action: 'releaseRegistry',
        registry,
        image,
        ...(dockerfile ? { dockerfile } : {}),
      })
      .then((answer) => {
        if (!answer.ok) {
          setRegistryError('How it is released could not be saved.');
          return;
        }
        if (answer.value.problem) {
          setRegistryError(answer.value.problem);
          return;
        }
        setEditingRegistry(false);
        setRegistryError(undefined);
        setLeavingSaid((now) => ({ ...now, recipe: answer.value.said ?? undefined }));
        readLeaving();
      })
      .finally(() => setSavingRegistry(false));
  };
  // What the tables are made from: read when its tab is opened, and again as things change
  const data = useView<{ answers: RuntimeResult<'answers.list'> }>(bridge, 'settingsTables');
  return (
    <div className="k-stack rl-narrowcol ps-tab">
      {/* (each setting one row, as in General: the help says what the switch means) */}
      {leaving ? (
        <FieldRows>
          <FieldRow name="Release by itself" help={leaving.byItself ? 'A milestone is released as soon as its last slice is merged. Relay tells you afterwards, in the project’s chat.' : 'A finished milestone is ready to release, and waits for your go under Needs you.'}>
            <Switch label="Release by itself" on={leaving.byItself} onChange={(on) => setLeave({ byItself: on })} />
          </FieldRow>
          <FieldRow name="Open pull requests instead of merging" help={leavingSaid.pullRequests ?? (leaving.pullRequests ? 'A slice that passed its tests and its check is put up as a pull request. The project’s own checks decide the merge; Relay watches it.' : 'A slice that passed its tests and its check is merged by Relay.')}>
            <Switch label="Open pull requests instead of merging" on={leaving.pullRequests} onChange={(on) => setLeave({ pullRequests: on })} />
          </FieldRow>
          <FieldRow name="How this project is released" help={leavingSaid.recipe ?? (leaving.recipe ? `Now: ${leaving.recipe}.${leaving.proved ? ` ${leaving.proved}` : ''}` : 'Not said yet. Relay asks in the project’s chat when a milestone is finished.')}>
            <Select
              label="How this project is released"
              value=""
              onChange={(value) => {
                if (!value) {
                  return;
                }
                if (value === 'releaseRegistry') {
                  openRegistryEditor();
                  return;
                }
                setRecipe(value as 'releaseFound' | 'releaseTag' | 'releaseOther' | 'releaseNone');
              }}
              options={[
                { value: '', label: leaving.recipe ?? 'Not said yet' },
                ...(suggestedRecipe?.kind === 'registry' && savedRecipe?.kind !== 'registry'
                  ? [{ value: 'releaseFound', label: `Use detected ${suggestedRecipe.registry}/${suggestedRecipe.image}` }]
                  : []),
                { value: 'releaseRegistry', label: savedRecipe?.kind === 'registry' ? 'Edit local Docker registry…' : 'Local Docker registry…' },
                { value: 'releaseOther', label: 'A command…' },
                { value: 'releaseTag', label: 'Tag the version and push' },
                { value: 'releaseNone', label: 'This project is not released' },
              ]}
            />
          </FieldRow>
          {savedRegistry && !editingRegistry ? (
            <FieldRow
              name="Local Docker registry"
              help={`Builds ${savedRegistry.dockerfile || 'Dockerfile'} and pushes ${savedRegistry.registry}/${savedRegistry.image} (+ :latest) with a git tag backup.`}
            >
              <div className="k-line">
                <Code>{`${savedRegistry.registry}/${savedRegistry.image}`}</Code>
                <Button size="sm" onClick={openRegistryEditor}>
                  Edit
                </Button>
              </div>
            </FieldRow>
          ) : null}
          {editingRegistry ? (
            <FieldRow
              name="Local Docker registry"
              help={registryError ?? 'Builds the Dockerfile, tags and pushes git backup, and pushes :<version> and :latest to the local registry.'}
            >
              <div className="k-stack">
                <div className="k-line">
                  <TextInput label="Registry" placeholder="10.99.0.1:5000" value={regHost} onChange={setRegHost} />
                  <TextInput label="Image" placeholder="shepless/my-app" value={regImage} onChange={setRegImage} />
                  <TextInput label="Dockerfile" placeholder="Dockerfile" value={regDockerfile} onChange={setRegDockerfile} />
                </div>
                <div className="k-line">
                  <Button variant="primary" size="sm" disabled={savingRegistry} onClick={saveRegistry}>
                    {savingRegistry ? 'Saving…' : 'Save'}
                  </Button>
                  <Button
                    variant="quiet"
                    size="sm"
                    disabled={savingRegistry}
                    onClick={() => {
                      setEditingRegistry(false);
                      setRegistryError(undefined);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            </FieldRow>
          ) : null}
        </FieldRows>
      ) : null}
      {/* (rarely looked at: what the owner has allowed, behind a disclosure; each can be removed) */}
      <FieldRows>
        <FieldRow name="Things you have allowed" help="Allowed once for this workspace, so Relay does not ask each time">
          <div className="ps-ctl">
            {data === undefined ? (
              <Empty>Reading…</Empty>
            ) : !data.answers.length ? (
              <span className="rl-muted">Nothing yet.</span>
            ) : (
              <Disclosure label={`Show ${data.answers.length}`} openLabel="Hide">
                <p className="ps-more rl-muted">Remove one and Relay asks again next time.</p>
                <div className="ps-list">
                  {data.answers.map((answer) => (
                    <div key={answer.key} className="ps-item">
                      <span className="k-grow">{answer.label}</span>
                      <span className="k-chip k-chip-quiet">{answer.value === 'allow' ? 'Allowed' : answer.value}</span>
                      <Button variant="link" onClick={() => void bridge.request('answers.remove', { key: answer.key })}>
                        Remove
                      </Button>
                    </div>
                  ))}
                </div>
              </Disclosure>
            )}
          </div>
        </FieldRow>
      </FieldRows>
    </div>
  );
}

/**
 * Project Settings: per-project core & readiness, staged uploads, removal, release/merge approvals,
 * test run budget & command, and the project engine log when available.
 */
export function ProjectSettingsSection({
  bridge,
  setup,
  core,
  now: given,
  projectId,
  activeTab,
  tab: givenTab,
  initialTab,
  onTabChange,
  initialApprovals,
  onSetupFix,
  onSetupHide,
  onRemove,
}: {
  bridge: Bridge;
  setup: ProjectSetup | undefined;
  core?: CoreView;
  now?: number;
  projectId?: string;
  /** Controlled active tab (for URL routing). */
  activeTab?: ProjectSettingsTab;
  /** Alias for `activeTab`. */
  tab?: ProjectSettingsTab;
  /** Initial uncontrolled tab fallback. */
  initialTab?: ProjectSettingsTab;
  onTabChange?(tab: ProjectSettingsTab): void;
  initialApprovals?: { leaving?: HostResult<'host.release.settings'>; editingRegistry?: boolean };
  onSetupFix(id: string): void;
  onSetupHide(): void;
  onRemove?(): void;
}) {
  const now = useClock(given);
  const caps = hostCapabilities();
  const { appPrefs, choosePref, feedback } = useAppPrefs(bridge, projectId);
  const activeProjectRef = useRef(projectId);
  activeProjectRef.current = projectId;
  const baseline = (what: 'run' | 'fix') => {
    const forProject = projectId;
    void bridge.host('host.plan.baseline', { do: what }).then((answer) => {
      if (activeProjectRef.current === forProject) {
        feedback.tell(answer, what === 'fix' ? 'Added to Side Requests, and built first.' : undefined);
      }
    });
  };

  const controlledTab = activeTab ?? givenTab;
  const [internalTab, setInternalTab] = useState<ProjectSettingsTab>(initialTab ?? 'general');
  useEffect(() => {
    if (initialTab) {
      setInternalTab(initialTab);
    }
  }, [initialTab]);
  const visibleTabs = PROJECT_SETTINGS_TABS.filter(([id]) => id !== 'logs' || (caps.hasServerLogs && Boolean(projectId)));
  const requestedTab = controlledTab ?? internalTab;
  const currentTab: ProjectSettingsTab = visibleTabs.some(([id]) => id === requestedTab) ? requestedTab : 'general';
  const selectTab = (next: ProjectSettingsTab) => {
    if (controlledTab === undefined) {
      setInternalTab(next);
    }
    onTabChange?.(next);
  };

  const hasSetupTodo = Boolean(setup?.root && setup.items.some((item) => item.state === 'todo'));
  const showNewCore = Boolean(appPrefs && typeof appPrefs.newCore === 'boolean');
  const showReady = Boolean(appPrefs?.newCore || core?.switching);
  const showUploads = Boolean(caps.usesBrowserFileUpload && projectId);
  const showRemove = Boolean(appPrefs && onRemove);
  const hasGeneralRows = showNewCore || showReady || showUploads || showRemove;

  return (
    // (Approach B: hairline field rows; `ps-page` lays out nothing itself, it scopes the rows' and the tab bar's look)
    <div className="ps-page">
      <PageTitle>Project Settings</PageTitle>
      {hasSetupTodo ? (
        <div className="k-stack rl-narrowcol">
          <SetupBanner setup={setup} onSetupFix={onSetupFix} onSetupHide={onSetupHide} />
        </div>
      ) : null}
      <Tabs<ProjectSettingsTab> label="Project Settings" tabs={visibleTabs.map(([id, label]) => ({ id, label }))} value={currentTab} onChange={selectTab} />
      {currentTab === 'general' ? (
        <div className="rl-narrowcol ps-tab">
          {appPrefs === undefined && !hasGeneralRows ? (
            <Empty>Reading…</Empty>
          ) : !hasGeneralRows ? (
            <Empty>No project-specific general settings here.</Empty>
          ) : (
            <FieldRows>
              <ProjectGeneralRows
                core={core}
                now={now}
                projectId={projectId}
                usesBrowserFileUpload={caps.usesBrowserFileUpload}
                appPrefs={appPrefs}
                onToggleNewCore={(on) => void choosePref('newCore', on)}
                onBaseline={baseline}
                onRemove={onRemove}
              />
            </FieldRows>
          )}
          <Feedback said={feedback.said} />
        </div>
      ) : currentTab === 'approvals' ? (
        <ApprovalsTab key={projectId ?? ''} bridge={bridge} initialApprovals={initialApprovals} />
      ) : currentTab === 'tests' ? (
        <TestsTab key={projectId ?? ''} bridge={bridge} now={now} />
      ) : currentTab === 'logs' && caps.hasServerLogs && projectId ? (
        <ServerLogsTab key={projectId} projectId={projectId} fixedSource="project" />
      ) : null}
    </div>
  );
}

/**
 * Global Settings: app-wide theme, notifications, start-at-login / server status, server operations,
 * server logs, and Relay self-health findings.
 */
export function GlobalSettingsSection({
  bridge,
  health,
  activeTab,
  tab: givenTab,
  initialTab,
  onTabChange,
  onCopyHealth,
  onClearHealth,
}: {
  bridge: Bridge;
  health: HealthReport | undefined;
  /** Controlled active tab (for URL routing). */
  activeTab?: GlobalSettingsTab;
  /** Alias for `activeTab`. */
  tab?: GlobalSettingsTab;
  /** Initial uncontrolled tab fallback. */
  initialTab?: GlobalSettingsTab;
  onTabChange?(tab: GlobalSettingsTab): void;
  onCopyHealth(): void;
  onClearHealth(): void;
}) {
  const caps = hostCapabilities();
  const { theme, chooseTheme } = useThemePref(bridge);
  const { appPrefs, choosePref, chooseNotifyEvent, feedback } = useAppPrefs(bridge);

  const controlledTab = activeTab ?? givenTab;
  const [internalTab, setInternalTab] = useState<GlobalSettingsTab | undefined>(initialTab);
  useEffect(() => {
    if (initialTab) {
      setInternalTab(initialTab);
    }
  }, [initialTab]);
  const visibleTabs = GLOBAL_SETTINGS_TABS.filter(
    ([id]) =>
      (id !== 'general' || theme !== null || controlledTab === 'general') &&
      (id !== 'notifications' || appPrefs !== null || controlledTab === 'notifications') &&
      (id !== 'server' || caps.hasServerStatus) &&
      (id !== 'logs' || caps.hasServerLogs),
  );
  const defaultTab: GlobalSettingsTab = theme === null ? 'health' : 'general';
  const requestedTab = controlledTab ?? internalTab ?? defaultTab;
  const currentTab: GlobalSettingsTab = visibleTabs.some(([id]) => id === requestedTab) ? requestedTab : defaultTab;
  const selectTab = (next: GlobalSettingsTab) => {
    if (controlledTab === undefined) {
      setInternalTab(next);
    }
    onTabChange?.(next);
  };
  useEffect(() => {
    feedback.clear();
  }, [currentTab]);

  const serverStatus = useServerStatus(caps.hasServerStatus && currentTab === 'general');
  const hasServerRows = caps.hasServerStatus && Boolean(serverStatus.snap.status);
  const hasGeneralRows = hasServerRows || Boolean(theme) || (!caps.hasServerStatus && Boolean(appPrefs));
  const pendingGeneralRead =
    theme === undefined ||
    (!caps.hasServerStatus && appPrefs === undefined) ||
    (caps.hasServerStatus && !hasServerRows && serverStatus.snap.checking);

  return (
    // (Approach B: hairline field rows, as Project Settings; `ps-page` lays out nothing itself, `gs-page` scopes Global's own look)
    <div className="ps-page gs-page">
      <PageTitle>Settings</PageTitle>
      <Tabs<GlobalSettingsTab> label="Settings" tabs={visibleTabs.map(([id, label]) => ({ id, label }))} value={currentTab} onChange={selectTab} />
      {currentTab === 'general' ? (
        <div className="rl-narrowcol">
          {!hasGeneralRows && pendingGeneralRead ? (
            <Empty>Reading…</Empty>
          ) : !hasGeneralRows ? (
            <Empty>Theme and notifications follow your editor’s settings.</Empty>
          ) : (
            <FieldRows>
              <GlobalGeneralRows
                hasServerStatus={caps.hasServerStatus}
                serverStatus={serverStatus}
                theme={theme}
                appPrefs={appPrefs}
                onChooseTheme={(value) => void chooseTheme(value)}
                onTogglePref={(key, on) => void choosePref(key, on)}
              />
            </FieldRows>
          )}
          <Feedback said={feedback.said} />
          <ModelTiersEditor bridge={bridge} />
        </div>
      ) : currentTab === 'notifications' ? (
        appPrefs === undefined ? (
          <div className="rl-narrowcol">
            <Empty>Reading…</Empty>
          </div>
        ) : appPrefs === null ? (
          <div className="rl-narrowcol">
            <Empty>Notifications follow your editor’s settings.</Empty>
          </div>
        ) : (
          <NotificationsTab
            appPrefs={appPrefs}
            feedback={feedback}
            onToggleNotify={(on) => void choosePref('notify', on)}
            onToggleEvent={(event, on) => void chooseNotifyEvent(event, on)}
          />
        )
      ) : currentTab === 'server' && caps.hasServerStatus ? (
        <div className="rl-narrowcol">
          <ServerOpsPanel />
        </div>
      ) : currentTab === 'logs' && caps.hasServerLogs ? (
        <ServerLogsTab fixedSource="server" />
      ) : currentTab === 'health' ? (
        <div className="k-stack rl-narrowcol">
          <HealthFindings health={health} onCopyHealth={onCopyHealth} onClearHealth={onClearHealth} emptyWhenNone />
        </div>
      ) : null}
    </div>
  );
}

/** Legacy combined Settings view kept until Shell switches to `ProjectSettingsSection` and `GlobalSettingsSection`. */
export function SettingsSection({ bridge, setup, health, core, now: given, projectId, initialTab, initialApprovals, onSetupFix, onSetupHide, onCopyHealth, onClearHealth, onRemove }: { bridge: Bridge; setup: ProjectSetup | undefined; health: HealthReport | undefined; /** The new core as the plan tells it, when it is on for this project: whether it can be built. */ core?: CoreView; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; /** Active project id (used by the web Server Logs viewer). */ projectId?: string; /** Optional tab to open initially (e.g. 'logs'). */ initialTab?: SettingsTab; /** Optional initial Approvals snapshot (for deterministic rendering/tests). */ initialApprovals?: { leaving?: HostResult<'host.release.settings'>; editingRegistry?: boolean }; onSetupFix(id: string): void; onSetupHide(): void; onCopyHealth(): void; onClearHealth(): void; /** Opens the drawer that removes this project from Relay. */ onRemove?(): void }) {
  const now = useClock(given);
  const todo = setup?.root ? setup.items.filter((item) => item.state === 'todo') : [];
  const { theme, chooseTheme } = useThemePref(bridge);
  const { appPrefs, choosePref, feedback } = useAppPrefs(bridge);
  const baseline = (what: 'run' | 'fix') => void bridge.host('host.plan.baseline', { do: what }).then((answer) => feedback.tell(answer, what === 'fix' ? 'Added to Side Requests, and built first.' : undefined));
  const caps = hostCapabilities();
  const [chosenTab, setTab] = useState<SettingsTab | undefined>(initialTab);
  useEffect(() => {
    if (initialTab) {
      setTab(initialTab);
    }
  }, [initialTab]);
  const tab: SettingsTab = chosenTab ?? (theme === null ? 'approvals' : 'general');
  const noted = todo.length + (health?.now.length ?? 0);
  const visibleTabs = SETTINGS_TABS.filter(([id]) => (id !== 'general' || theme !== null) && (id !== 'logs' || caps.hasServerLogs) && (id !== 'server' || caps.hasServerStatus));
  return (
    <>
      <PageTitle>Settings</PageTitle>
      {/* (what is left to set up, and what Relay noticed about itself: said at the top when there is any, whichever tab is open; they are what the count on Settings counts) */}
      {noted ? (
        <div className="k-stack rl-narrowcol">
          <SetupBanner setup={setup} onSetupFix={onSetupFix} onSetupHide={onSetupHide} />
          <HealthFindings health={health} onCopyHealth={onCopyHealth} onClearHealth={onClearHealth} />
        </div>
      ) : null}
      <Tabs<SettingsTab> label="Settings" tabs={visibleTabs.map(([id, label]) => ({ id, label }))} value={tab} onChange={setTab} />
      {tab === 'general' && theme !== null ? (
        // (the approved design: each setting one row, its name and help on the left and its control on the right)
        <div className="rl-narrowcol">
          {!caps.hasServerStatus && theme === undefined && !appPrefs ? (
            <Empty>Reading…</Empty>
          ) : (
            // (the app's and the project's rows alike are hairline field rows, Approach B)
            <div className="ps-page">
              <FieldRows>
                <GlobalGeneralRows
                  hasServerStatus={caps.hasServerStatus}
                  theme={theme}
                  appPrefs={appPrefs}
                  onChooseTheme={(value) => void chooseTheme(value)}
                  onTogglePref={(key, on) => void choosePref(key, on)}
                />
                <ProjectGeneralRows
                  core={core}
                  now={now}
                  projectId={projectId}
                  usesBrowserFileUpload={caps.usesBrowserFileUpload}
                  appPrefs={appPrefs}
                  onToggleNewCore={(on) => void choosePref('newCore', on)}
                  onBaseline={baseline}
                  onRemove={onRemove}
                />
              </FieldRows>
            </div>
          )}
          <Feedback said={feedback.said} />
        </div>
      ) : tab === 'server' && caps.hasServerStatus ? (
        <div className="rl-narrowcol">
          <ServerOpsPanel />
        </div>
      ) : tab === 'logs' && caps.hasServerLogs ? (
        <ServerLogsTab projectId={projectId} />
      ) : tab === 'tests' ? (
        <TestsTab bridge={bridge} now={now} />
      ) : tab === 'approvals' ? (
        <ApprovalsTab bridge={bridge} initialApprovals={initialApprovals} />
      ) : null}
    </>
  );
}

export type ProjectSettingsTab = 'general' | 'approvals' | 'tests' | 'logs';
export const PROJECT_SETTINGS_TABS: [ProjectSettingsTab, string][] = [
  ['general', 'General'],
  ['approvals', 'Approvals'],
  ['tests', 'Tests'],
  ['logs', 'Logs'],
];

export type GlobalSettingsTab = 'general' | 'notifications' | 'server' | 'logs' | 'health';
export const GLOBAL_SETTINGS_TABS: [GlobalSettingsTab, string][] = [
  ['general', 'General'],
  ['notifications', 'Notifications'],
  ['server', 'Server'],
  ['logs', 'Logs'],
  ['health', 'Health'],
];

export type SettingsTab = 'general' | 'approvals' | 'tests' | 'server' | 'logs';
const SETTINGS_TABS: [SettingsTab, string][] = [['general', 'General'], ['approvals', 'Approvals'], ['tests', 'Tests'], ['server', 'Server'], ['logs', 'Logs']];
/** The budgets the owner can choose for the full test run, in minutes. */
const BUDGETS = [1, 2, 3, 5, 10];
/** "1 min 40 s", "45 s", "3 min": how long a run took. */
const lengthOf = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
};

/**
 * Settings › Tests (stage 4, D.6 and D.7): the project's full test run against its budget, when it was last timed and
 * with what, and the budget itself.
 */
export function TestsTab({ bridge, now, initial }: { bridge: Bridge; now: number; /** What is shown before the host answers. */ initial?: HostResult<'host.tests.get'> }) {
  const [tests, setTests] = useState<HostResult<'host.tests.get'> | undefined>(initial);
  const [editingCmd, setEditingCmd] = useState(false);
  const [cmdDraft, setCmdDraft] = useState('');
  const [savingCmd, setSavingCmd] = useState(false);
  const mountedRef = useRef(true);
  const load = useCallback(
    () =>
      void bridge.host('host.tests.get', {}).then((answer) => {
        if (mountedRef.current && answer.ok) {
          setTests(answer.value);
        }
      }),
    [bridge],
  );
  useEffect(() => {
    mountedRef.current = true;
    load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);
  const set = (change: { fullRunBudget?: number; command?: string }) => bridge.host('host.tests.set', change).then(load);
  const saveCommand = () => {
    if (savingCmd) {
      return;
    }
    setSavingCmd(true);
    void set({ command: cmdDraft.trim() }).finally(() => {
      setSavingCmd(false);
      setEditingCmd(false);
    });
  };
  const last = tests?.last;
  const took = last?.endedAt ? last.endedAt - last.startedAt : null;
  const budget = tests?.budgetMinutes ?? 3;
  const says = took !== null ? `${lengthOf(took)} of ${budget} min` : `not timed yet, of ${budget} min`;
  const counts = last && last.passed !== null ? `: ${last.passed} passed${last.failed ? `, ${last.failed} failed` : ''}` : '';
  return (
    <div className="k-stack rl-narrowcol ps-tab">
      <FieldRows>
        <FieldRow
          name="Test command"
          help={tests?.command ? `Runs before each slice merges: ${tests.command}` : 'Relay knows no command that runs this project’s tests yet.'}
        >
          {editingCmd ? (
            <div className="k-line">
              <input
                className="k-input"
                type="text"
                aria-label="Test command"
                placeholder="npm test"
                value={cmdDraft}
                disabled={savingCmd}
                onChange={(event) => setCmdDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    saveCommand();
                  } else if (event.key === 'Escape') {
                    setEditingCmd(false);
                  }
                }}
                autoFocus
              />
              <Button variant="primary" size="sm" disabled={savingCmd} onClick={saveCommand}>
                {savingCmd ? 'Saving…' : 'Save'}
              </Button>
              <Button variant="quiet" size="sm" disabled={savingCmd} onClick={() => setEditingCmd(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <div className="k-line">
              {tests?.command ? <Code>{tests.command}</Code> : <span className="rl-muted">Not set</span>}
              <Button
                size="sm"
                onClick={() => {
                  setCmdDraft(tests?.command ?? '');
                  setEditingCmd(true);
                }}
              >
                {tests?.command ? 'Change' : 'Set'}
              </Button>
            </div>
          )}
        </FieldRow>
        <FieldRow
          name={`Full test run: ${says}`}
          help={`Timed by Relay when nothing is being built, at most once a day and after each milestone is done.${last ? ` Last timed ${agoOf(last.startedAt, now)}, with ${last.command}${counts}.` : tests?.command ? ` It runs ${tests.command}.` : ' Relay knows no command that runs this project’s tests.'}`}
        >
          <Bar value={took ?? 0} of={budget * 60_000} tone={tests?.over ? 'bad' : undefined} says={says} />
        </FieldRow>
        <FieldRow name="Time budget for the full run" help="How long the whole run may take">
          <div className="ps-ctl">
            <Select
              label="Time budget for the full run"
              value={String(budget)}
              onChange={(value) => void set({ fullRunBudget: Number(value) })}
              options={[...new Set([...BUDGETS, budget])].sort((a, b) => a - b).map((minutes) => ({ value: String(minutes), label: `${minutes} minute${minutes === 1 ? '' : 's'}` }))}
            />
            <Disclosure label="What happens over it">
              <p className="ps-more">Over it, Relay files a Side Request by itself to bring the run back under: duplicates merged, the slowest made faster, tests that prove nothing new removed.</p>
            </Disclosure>
          </div>
        </FieldRow>
      </FieldRows>
    </div>
  );
}


/**
 * A milestone's release on its page (docs/plans/relay-core.md, rule 7): ready, with what will run and its notes, and
 * Release (the owner's go; "Not yet" keeps it here, quietly); being released; released, with its version and when; or
 * failed, with what Lead found, what was already done, and buttons that name what they do.
 */
export function ReleaseBox({ milestone, more, now }: { milestone: PlanMilestone; more: Pick<RoadmapActions, 'release' | 'releaseNotYet' | 'fixRelease'>; now: number }) {
  const release = milestone.release as NonNullable<PlanMilestone['release']>;
  const notes = (
    <details className="k-fold">
      <summary>
        <b>Release notes</b>
      </summary>
      <Markdown text={release.notes} />
    </details>
  );
  if (release.state === 'released') {
    return (
      <section className="k-box" aria-label="Its release">
        <div className="k-line">
          <Dot of="ok" />
          <b>Released{release.version ? ` ${release.version}` : ''}</b>
          {release.releasedAt ? <span className="k-hint">{agoOf(release.releasedAt, now)}</span> : null}
        </div>
        {release.already ? <p className="rl-muted">{release.already}</p> : null}
        {notes}
      </section>
    );
  }
  if (release.state === 'releasing') {
    return (
      <section className="k-box" aria-label="Its release">
        <div className="k-line">
          <span className="k-spin" aria-hidden="true" />
          <b>Releasing</b>
        </div>
        <p className="rl-muted">{release.runs}</p>
      </section>
    );
  }
  if (release.state === 'failed') {
    return (
      <section className="k-box k-box-bad" aria-label="Its release">
        <h3>The release failed</h3>
        {release.found ? <p>{release.found}</p> : null}
        {release.already ? <p className="rl-muted">{release.already}</p> : null}
        {release.output ? (
          <details className="k-fold">
            <summary>
              <b>The output</b>
              <span className="rl-muted">the end of what failed</span>
            </summary>
            <pre className="rl-out">{release.output}</pre>
          </details>
        ) : null}
        <div className="k-line">
          {release.safe !== false ? (
            <Button variant="primary" onClick={() => more.release?.(milestone.id)}>
              Try the release again
            </Button>
          ) : null}
          <Button variant={release.safe === false ? 'primary' : 'secondary'} onClick={() => more.fixRelease?.(milestone.id)}>
            Ask Lead to fix the release
          </Button>
        </div>
      </section>
    );
  }
  return (
    <section className={`k-box${release.notYet ? '' : ' k-box-release'}`} aria-label="Its release">
      <h3>Ready to release</h3>
      <p className="rl-muted">
        {release.version ? `It would be ${release.version}. ` : ''}
        {release.runs}
      </p>
      {notes}
      <div className="k-line">
        <Button variant="primary" onClick={() => more.release?.(milestone.id)}>
          Release
        </Button>
        {release.notYet ? null : <Button onClick={() => more.releaseNotYet?.(milestone.id)}>Not yet</Button>}
      </div>
    </section>
  );
}

/**
 * A milestone's own page: what it is for, how far it is, what is asked of the owner (plan, release, or fix),
 * its slices, and closed Dependency graph / More details disclosures.
 */
export function MilestonePage({ milestone, entries, actions, more, onSlice, now: given }: { milestone: PlanMilestone; entries: SliceEntry[]; actions: Pick<PlanActions, 'planMilestone' | 'openChat' | 'build'>; more: RoadmapActions; onSlice(specPath: string): void; /** The time now; left out, the shared clock's (`useClock`). */ now?: number }) {
  const now = useClock(given);
  const record = milestone.record;
  const { done } = milestoneProgress(milestone);
  const stands = milestoneStanding(milestone, milestone.status);
  const into = record?.baseBranch ?? 'your branch';
  const commitFirst = record?.failure?.owner === 'commit';
  const ready = entries.filter((entry) => milestone.ready.includes(entry.slice.specPath) && entry.phase === 'plan');
  const releaseReady = milestone.release?.state === 'ready' && !milestone.release.notYet;
  const chipClass = releaseReady ? 'k-chip-release' : stands.tone === 'quiet' ? '' : `k-chip-${stands.tone}`;
  const hasDeps = entries.some((entry) => entry.slice.needs.length > 0);
  const details: [string, ReactNode][] = [
    ['Release', milestone.release?.state === 'released' ? `Released${milestone.release.version ? ` ${milestone.release.version}` : ''}` : 'When its last slice merges'],
    ['Merges into', into],
    ...(record?.branch ? [['Branch', <Code>{record.branch}</Code>] as [string, ReactNode]] : []),
    ...(record?.mergeCommit ? [['Merge commit', <Code>{record.mergeCommit}</Code>] as [string, ReactNode]] : []),
    ['Slices', `${done} of ${entries.length} merged`],
  ];
  return (
    <>
      <PageTitle>{`Milestone · ${tagOf(milestone)}`}</PageTitle>
      {/* (its buttons are all in the bar: build what is ready, or plan its slices; Delete under More unless it is all there is) */}
      <ActionBar>
        <BarActions
          actions={[
            // (always there: a chat with Lead about this milestone and its slices' plans)
            more.reviewMilestone ? { label: 'Review plan', icon: 'comment-discussion', title: 'Opens a chat with Lead about this milestone: what it is for, its slices and their plans', run: () => more.reviewMilestone?.(milestone.id) } : null,
            milestone.planning ? { label: 'Open its chat', run: () => actions.openChat(milestone.planning as string) } : null,
            !entries.length && !milestone.planning && milestone.canPlan ? { label: 'Plan its slices', primary: true, run: () => actions.planMilestone(milestone.id, milestone.title) } : null,
            ...ready.map((entry, index) => ({ label: `Build slice ${entry.n}`, primary: index === 0, rare: index > 0, title: `Builds ${entry.slice.title} on its own branch, tests it, has it checked and merges it`, run: () => actions.build(entry.slice.specPath) })),
            more.deleteMilestone && record?.state !== 'merging' ? { label: 'Delete', danger: true, title: 'Removes it from the roadmap with its slice plans, after asking once', run: () => more.deleteMilestone?.(milestone.id) } : null,
          ]}
        />
      </ActionBar>
      <About
        chip={<span className={`k-chip k-chip-accent${chipClass ? ` ${chipClass}` : ''}`}>{stands.word}</span>}
        where={tagOf(milestone)}
        heading={milestone.title}
      >
        {milestone.summary[0] ?? milestone.hint}
      </About>
      {entries.length ? (
        <div className="k-meter ms-meter">
          <Bar value={done} of={entries.length} says={`${done} of ${entries.length} merged`} />
          <span>
            {done} of {entries.length} merged
          </span>
        </div>
      ) : null}
      {/* (its release, the last step: ready for the owner's go, released, or what went wrong) */}
      {milestone.release ? <ReleaseBox milestone={milestone} more={more} now={now} /> : null}
      {!entries.length ? (
        <section className="k-box">
          <h3>{milestone.planning ? 'Being broken into slices now' : 'Not broken into slices yet'}</h3>
          <p className="rl-muted">Lead and the Architect write its slices, each with what it is for and its checks. They appear here by themselves; nothing is built until you start it.</p>
        </section>
      ) : record?.state === 'failed' ? (
        <>
          <h2 className="rl-s">Waiting on you</h2>
          <FailureCard
            reason={record.reason ?? 'it could not be merged'}
            failure={record.failure ?? (commitFirst ? { owner: 'commit', branch: null, again: '', output: null, tried: [] } : null)}
            onAgain={() => more.retryMilestone(milestone.id)}
            onFix={more.fixMilestone ? () => more.fixMilestone?.(milestone.id) : undefined}
            onSettle={more.settleMilestone ? (action) => more.settleMilestone?.(milestone.id, action) : undefined}
            onCommit={{ label: 'Commit and carry on', title: 'Asks for a commit message, commits your uncommitted changes with it, and the merge carries on by itself', run: more.commitFirst }}
          >
            <p className="rl-muted">
              Every slice is done, but the milestone is not merged into <code>{into}</code> yet.
            </p>
          </FailureCard>
        </>
      ) : record?.state === 'done' && done === entries.length ? (
        <div className="k-line">
          <Dot of="ok" />
          <span>
            Merged into <code>{into}</code>
            {record.mergeCommit ? (
              <>
                {' '}
                as <code>{record.mergeCommit}</code>
              </>
            ) : null}
            .
          </span>
        </div>
      ) : record?.state === 'merging' ? (
        <div className="k-line">
          <span className="k-spin" aria-hidden="true" />
          <span>
            Being merged into <code>{into}</code>: brought up to date with it and tested first.
          </span>
        </div>
      ) : null}
      {entries.length ? (
        <>
          <Label>Slices</Label>
          <div className="ms-slices">
            {entries.map((entry) => (
              <SliceItem key={entry.slice.specPath} entry={entry} onPick={onSlice} now={now} />
            ))}
          </div>
        </>
      ) : null}
      {hasDeps ? (
        <div>
          <Disclosure label="Dependency graph">
            <div className="ms-deps">
              {entries.map((entry) => {
                const deps = entry.slice.needs.map((spec) => entries.find((candidate) => candidate.slice.specPath === spec)).filter((candidate): candidate is SliceEntry => Boolean(candidate));
                return (
                  <div key={entry.slice.specPath} className="tl-i">
                    <span className="tl-m">{entry.n}</span>
                    <span className="tl-h">
                      <b>{entry.slice.title}</b>
                      <span className="rl-muted">{deps.length ? `← ${deps.map((dep) => dep.n).join(', ')}` : '· ready'}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          </Disclosure>
        </div>
      ) : null}
      <div>
        <Disclosure label="More details">
          <KeyValue rows={details} />
        </Disclosure>
      </div>
    </>
  );
}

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
