import { recordUrlOf, type RpcOutput, type RunId } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { projectHref } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { cn } from '../ui/cn';
import { RelayLoader } from '../ui/relay-logo';
import { AgentTranscriptSlideOver, useNow } from './AgentTranscriptSlideOver';
import { ChatMarkdown } from './ChatMarkdown';
import { CostSourceBadge, costText } from './efficiency/CostSourceBadge';
import { FileCard } from './FileCard';
import { GateControl, playbookGateInput, RUN_STYLE, StepRow, StopRun, stepAgentOf, type ResolveGate } from './PlaybookRunCard';
import { Button, ButtonGroup } from './relay/Button';
import { Skeleton, Stat, StatGrid } from './relay/Extras';
import { Icon } from './relay/Icon';
import { Row, Spacer, Text } from './relay/Layout';
import { ActionMenu } from './relay/Menu';
import { DrillPage } from './relay/Mobile';
import { EmptyState, Panel, PanelRow, StatusRow } from './relay/Panel';
import { StatusBadge, type StatusTone } from './relay/Status';
import { MasterDetail } from './relay/Templates';
import { duration } from './SliceStepTrack';
import { describeCron } from './trigger-schedule';
import { EVENT_LABEL, type Trigger } from './TriggerSheet';
import { ago } from './WorkBoard';
import { messageOf } from '../transport/error';

type TriggerRun = RpcOutput<'triggers.runs'>['runs'][number];
type RunStep = TriggerRun['steps'][number];

/** How many of a trigger's runs the history shows: the newest, enough to compare without paging. */
const RUNS_SHOWN = 10;

const utcText = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const cooldownText = (ms: number): string => (ms === 0 ? 'No cooldown' : `Cooldown ${duration(ms)}`);
const renderNoCard = () => null;

/** A trigger's last run as the tone its list row and header show; never run reads as planned. */
export const lastRunTone = (trigger: Trigger): StatusTone => (trigger.lastRunStatus === null ? 'planned' : RUN_STYLE[trigger.lastRunStatus].tone);

/** What fires a trigger, in words: its schedule or its event. */
export const firesText = (trigger: Trigger): string => (trigger.eventKind === null ? describeCron(trigger.cron ?? '') : EVENT_LABEL[trigger.eventKind]);

/** The unread cue: a small dot in the primary colour, named for assistive tech. */
export function UnreadDot() {
  return <span role="img" aria-label="Unread" className="inline-block size-1.5 shrink-0 rounded-full bg-primary" />;
}

/**
 * The trigger's newest runs, read on mount and again whenever its last run changes or ends (the `triggers` view says so),
 * or on `reload`. A failed read keeps the runs last shown beside its error; only the latest read's answer is kept.
 */
function useTriggerRuns(projectId: string, trigger: Trigger) {
  const socket = useTransport();
  const [runs, setRuns] = useState<readonly TriggerRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const { triggerId, lastRunId, lastRunStatus } = trigger;
  useEffect(() => {
    let current = true;
    setError(null);
    socket.call('triggers.runs', { triggerId, limit: RUNS_SHOWN }, projectId).then(
      (out) => current && setRuns(out.runs),
      (failure: unknown) => current && setError(messageOf(failure)),
    );
    return () => {
      current = false;
    };
  }, [socket, projectId, triggerId, lastRunId, lastRunStatus, asked]);
  const reload = useCallback(() => setAsked((count) => count + 1), []);
  return { runs, error, reload };
}

/**
 * Marks the trigger read while its output is shown and unread: once per run it last started, so a failed or answered
 * call is never repeated by a re-render; a failure offers a retry.
 */
function useMarkRead(projectId: string, trigger: Trigger) {
  const socket = useTransport();
  const marked = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { triggerId, unread } = trigger;
  const key = `${triggerId}:${trigger.lastRunId ?? ''}`;
  const mark = useCallback(() => {
    marked.current = key;
    setError(null);
    socket.call('triggers.markRead', { triggerId }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
  }, [socket, projectId, triggerId, key]);
  useEffect(() => {
    if (unread && marked.current !== key) mark();
  }, [unread, key, mark]);
  return { error, retry: mark };
}

/** Run now and the two-step Delete: what is busy, and why the last one failed. */
function useTriggerActions(projectId: string, trigger: Trigger, ran: () => void) {
  const socket = useTransport();
  const [busy, setBusy] = useState<'run' | 'remove' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const call = (what: 'run' | 'remove', send: () => Promise<unknown>, failed: string, done: () => void) => {
    setBusy(what);
    setError(null);
    send().then(
      () => {
        setBusy(null);
        done();
      },
      (failure: unknown) => {
        setBusy(null);
        setError(`${failed}: ${messageOf(failure)}`);
      },
    );
  };
  const { triggerId } = trigger;
  return {
    busy, confirming, error,
    runNow: () => call('run', () => socket.call('triggers.test', { triggerId }, projectId), 'Not started', ran),
    // the view drops a removed trigger and the screen moves on; until then its buttons stay disabled
    remove: () => call('remove', () => socket.call('triggers.remove', { triggerId }, projectId), 'Not deleted', () => setConfirming(false)),
    confirm: setConfirming,
  };
}

interface TriggerOutputPaneProps {
  readonly projectId: string;
  readonly trigger: Trigger;
  /** The trigger's shown title: its name, else its workflow's title. */
  readonly title: string;
  readonly workflowTitle: string;
  /** A phone shows the trigger as a page of its own; a desktop shows it beside `rail`. */
  readonly phone: boolean;
  /** The trigger list a desktop shows beside the detail. */
  readonly rail: ReactNode;
  readonly onEdit: () => void;
}

const stateBadge = (trigger: Trigger) => <StatusBadge tone={trigger.enabled ? 'completed' : 'archived'}>{trigger.enabled ? 'Active' : 'Paused'}</StatusBadge>;

/**
 * One trigger's detail: what it is and its actions, then its facts and the output of its runs: the newest runs to pick
 * from, and the picked run's report inline, its kept files, and its steps (each opening its transcript), with Stop while
 * it runs. Seeing its output marks the trigger read. Mount it per trigger (`key`), so nothing of another trigger's lingers.
 */
export function TriggerOutputPane({ projectId, trigger, title, workflowTitle, phone, rail, onEdit }: TriggerOutputPaneProps) {
  const history = useTriggerRuns(projectId, trigger);
  const read = useMarkRead(projectId, trigger);
  const actions = useTriggerActions(projectId, trigger, history.reload);
  const [picked, setPicked] = useState<{ readonly lastRunId: RunId | null; readonly runId: RunId } | null>(null);
  // a pick holds until the trigger starts another run, which then shows
  const selected = history.runs?.find((run) => picked?.lastRunId === trigger.lastRunId && run.runId === picked.runId) ?? history.runs?.[0] ?? null;
  const body = (
    <>
      {phone && <Text muted className="break-words">{trigger.objective}</Text>}
      {read.error !== null && <Failure text={`Could not mark it read: ${read.error}`} onRetry={read.retry} />}
      {actions.error !== null && <Failure text={actions.error} />}
      <TriggerFacts trigger={trigger} workflowTitle={workflowTitle} />
      <RunHistory projectId={projectId} title={title} history={history} selected={selected} phone={phone} onPick={(runId) => setPicked({ lastRunId: trigger.lastRunId, runId })} />
    </>
  );
  if (phone) {
    return (
      <DrillPage title={title} backLabel="Triggers" backTo={projectHref(projectId, 'triggers')} meta={stateBadge(trigger)} footer={<TriggerActions actions={actions} size="touch" onEdit={onEdit} />}>
        {body}
      </DrillPage>
    );
  }
  const header = (
    <>
      <Row gap={3}>
        <Text as="h2" variant="title" truncate>{title}</Text>
        {stateBadge(trigger)}
        <Spacer />
        <ButtonGroup><TriggerActions actions={actions} size="md" onEdit={onEdit} /></ButtonGroup>
      </Row>
      <Text muted className="break-words">{trigger.objective}</Text>
    </>
  );
  return <MasterDetail rail={rail} detailHeader={header}>{body}</MasterDetail>;
}

/** What fires the trigger, its workflow, when it last fired and next will, and its cooldown. */
function TriggerFacts({ trigger, workflowTitle }: { readonly trigger: Trigger; readonly workflowTitle: string }) {
  return (
    <StatGrid framed>
      <Stat label="When" value={firesText(trigger)} sub={trigger.cron !== null ? <code className="font-mono">{trigger.cron}</code> : undefined} />
      <Stat label="Workflow" value={workflowTitle} />
      <Stat label="Last run" value={trigger.lastFiredAt === null ? 'Never' : ago(trigger.lastFiredAt)} />
      <Stat label="Next run" value={trigger.nextFireAt === null ? '—' : utcText(trigger.nextFireAt)} sub={cooldownText(trigger.cooldownMs)} />
    </StatGrid>
  );
}

interface TriggerActionsProps {
  readonly actions: ReturnType<typeof useTriggerActions>;
  readonly size: 'md' | 'touch';
  readonly onEdit: () => void;
}

/** Run now, Edit and a menu with Delete (asked once more before it is sent); why the last one failed shows above the facts. */
function TriggerActions({ actions, size, onEdit }: TriggerActionsProps) {
  if (actions.confirming) {
    return (
      <>
        <Button size={size} variant="ghost" onClick={() => actions.confirm(false)}>Keep</Button>
        <Button size={size} variant="danger" disabled={actions.busy !== null} onClick={actions.remove}>Confirm delete</Button>
      </>
    );
  }
  return (
    <>
      <Button size={size} icon="play" disabled={actions.busy !== null} onClick={actions.runNow}>{actions.busy === 'run' ? 'Starting…' : 'Run now'}</Button>
      <Button size={size} icon="pen-line" onClick={onEdit}>Edit</Button>
      <ActionMenu label="Trigger actions" size={size} className="flex-none!" items={[{ id: 'delete', label: 'Delete', icon: 'trash-2', destructive: true, disabled: actions.busy !== null, onSelect: () => actions.confirm(true) }]} />
    </>
  );
}

/** A failed call, in words, and Retry when it can be asked again. */
function Failure({ text, onRetry }: { readonly text: string; readonly onRetry?: () => void }) {
  return (
    <Panel tone="failed">
      <PanelRow>
        <p role="alert" className="small m-0 min-w-0 flex-1 break-words text-destructive">{text}</p>
        {onRetry !== undefined && <Button size="sm" onClick={onRetry}>Retry</Button>}
      </PanelRow>
    </Panel>
  );
}

interface RunHistoryProps {
  readonly projectId: string;
  readonly title: string;
  readonly history: ReturnType<typeof useTriggerRuns>;
  readonly selected: TriggerRun | null;
  readonly phone: boolean;
  readonly onPick: (runId: RunId) => void;
}

/** The newest runs as rows to pick from, then the picked run's output; or what stands in their place. */
function RunHistory({ projectId, title, history, selected, phone, onPick }: RunHistoryProps) {
  const { runs, error, reload } = history;
  const failed = error !== null && <Failure text={`Could not read its runs: ${error}`} onRetry={reload} />;
  if (runs === null) return <>{failed || <div role="status" aria-label="Reading its runs" className="flex flex-col gap-2"><Skeleton className="h-12 w-full" /><Skeleton className="h-40 w-full" /></div>}</>;
  if (runs.length === 0) return <>{failed}<EmptyState size="panel" icon="zap" description="No runs yet. Run it now, or wait for it to fire." /></>;
  return (
    <>
      {failed}
      <Panel title="Run history" count={runs.length}>
        {runs.map((run) => <RunRow key={run.runId} run={run} selected={run.runId === selected?.runId} phone={phone} onPick={() => onPick(run.runId)} />)}
      </Panel>
      {selected?.endedAt === null && <RunSync key={selected.runId} projectId={projectId} runId={selected.runId} onChanged={reload} />}
      {selected !== null && <RunOutput key={selected.runId} projectId={projectId} title={title} run={selected} onChanged={reload} />}
    </>
  );
}

/** How long a run took, or has taken so far while it runs. */
function RunDuration({ run }: { readonly run: TriggerRun }) {
  const now = useNow(run.endedAt === null);
  return <span className="tabular-nums">{duration(run.durationMs ?? (run.endedAt ?? now) - run.createdAt)}</span>;
}

function RunRow({ run, selected, phone, onPick }: { readonly run: TriggerRun; readonly selected: boolean; readonly phone: boolean; readonly onPick: () => void }) {
  const style = RUN_STYLE[run.state];
  return (
    <StatusRow
      layout={phone ? 'stacked' : 'inline'}
      tone={style.tone}
      title={<span className={cn(run.unread && 'font-semibold')}>{when(run.createdAt)}</span>}
      meta={<><RunDuration run={run} /> · {costText(run.costUsd, run.costSource)}</>}
      cue={run.unread ? <UnreadDot /> : undefined}
      actions={<Icon name={selected ? 'chevron-down' : 'chevron-right'} className="text-muted-foreground" />}
      onClick={onPick}
    />
  );
}

/** What a run kept to open: its report first, then each step's reports and designs, each once. */
const filesOf = (run: TriggerRun): string[] => [...new Set([...(run.reportPath === null ? [] : [run.reportPath]), ...run.steps.flatMap((step) => step.artifacts.map((artifact) => artifact.path))])];

/**
 * Asks for the run's output again whenever the live `workRail` view shows the open run's steps moved (a step started,
 * ended or was sent back), which `triggers.runs` alone, read on a run's start and end, never says. Renders nothing.
 */
function RunSync({ projectId, runId, onChanged }: { readonly projectId: string; readonly runId: RunId; readonly onChanged: () => void }) {
  const rail = useLastReady(useView({ name: 'workRail', projectId }));
  const playbook = rail?.playbooks.find((each) => each.runId === runId);
  const seen = useRef<string | null>(null);
  const signature = playbook === undefined ? null : JSON.stringify([playbook.state, playbook.steps.map((step) => [step.name, step.status, step.sessionId, step.endedAt])]);
  useEffect(() => {
    // the first reading is what the history was read with; only a later one differs
    if (signature !== null && seen.current !== null && seen.current !== signature) onChanged();
    if (signature !== null) seen.current = signature;
  }, [signature, onChanged]);
  return null;
}

/** A run's output: the gate it waits at, how it stands, its report (or its last step's summary), its files and its steps. */
function RunOutput({ projectId, title, run, onChanged }: { readonly projectId: string; readonly title: string; readonly run: TriggerRun; readonly onChanged: () => void }) {
  const socket = useTransport();
  const [opened, setOpened] = useState<RunStep | null>(null);
  const running = run.state === 'running';
  const waiting = run.state === 'awaiting_gate';
  const style = RUN_STYLE[run.state];
  const recordUrl = useCallback((path: string) => recordUrlOf(projectId, path), [projectId]);
  // a stop or an answer moves the run on at once: read it again rather than wait for the view to say its last run changed
  const stop = useCallback((runId: RunId) => socket.call('pipeline.stop', { target: 'run', runId }, projectId).then((out) => (onChanged(), out)), [socket, projectId, onChanged]);
  const resolveGate = useCallback<ResolveGate>(
    (runId, approve, note, revise) => socket.call('pipeline.resolve', playbookGateInput(runId, approve, note, revise), projectId).then((out) => (onChanged(), out)),
    [socket, projectId, onChanged],
  );
  // the step shown follows the run as it is read again; a step that left it stays as opened
  const watched = useMemo(() => (opened === null ? null : stepAgentOf(title, run.steps.find((step) => step.name === opened.name && step.sessionId === opened.sessionId) ?? opened)), [opened, run, title]);
  const summary = run.steps.findLast((step) => step.summary !== null)?.summary ?? null;
  const files = filesOf(run);
  return (
    <article aria-label="Run output" className="flex min-w-0 flex-col gap-4">
      {waiting && (
        <Panel tone="attention" title="Approve to continue" actions={<StatusBadge tone="needs_user" icon={false}>Needs you</StatusBadge>}>
          <PanelRow top>
            <div className="min-w-0 flex-1"><GateControl runId={run.runId} steps={run.steps} resolveGate={resolveGate} /></div>
          </PanelRow>
        </Panel>
      )}
      {run.error !== null && <Panel tone="failed"><PanelRow top><p role="alert" className="small m-0 break-words text-destructive">{run.error}</p></PanelRow></Panel>}
      <Panel title="Output">
        <PanelRow>
          <Row gap={2} wrap className="flex-1">
            <StatusBadge tone={style.tone}>{style.word}</StatusBadge>
            <Text variant="small" muted><RunDuration run={run} /></Text>
            <Text variant="small" muted>{costText(run.costUsd, run.costSource)}</Text>
            <CostSourceBadge source={run.costSource} />
            {running && <><Spacer /><StopRun runId={run.runId} stop={stop} /></>}
          </Row>
        </PanelRow>
        <PanelRow top>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {run.reportMarkdown !== null ? (
              <>
                <ChatMarkdown text={run.reportMarkdown} streaming={false} renderCard={renderNoCard} />
                {run.reportTruncated && <Text variant="small" muted>Showing the start of the report; open it below for the rest.</Text>}
              </>
            ) : summary !== null ? (
              <ChatMarkdown text={summary} streaming={false} renderCard={renderNoCard} />
            ) : running ? (
              <p className="small m-0 flex items-center gap-2 text-muted-foreground"><RelayLoader label="Running" /> Working on it…</p>
            ) : (
              <Text variant="small" muted>{run.endedAt === null ? 'Nothing kept yet.' : 'This run kept no report.'}</Text>
            )}
          </div>
        </PanelRow>
        {files.length > 0 && <PanelRow top><div className="flex min-w-0 flex-1 flex-col gap-2">{files.map((path) => <FileCard key={path} shown={path} fileUrl={recordUrl} />)}</div></PanelRow>}
        <PanelRow top>
          <ol aria-label="Steps" className="-mx-2 m-0 flex min-w-0 flex-1 list-none flex-col gap-0.5 p-0">
            {run.steps.map((step) => (
              <li key={step.name} className="min-w-0">
                <StepRow step={step} onOpen={step.sessionId === null ? null : () => setOpened(step)} />
              </li>
            ))}
          </ol>
        </PanelRow>
      </Panel>
      <AgentTranscriptSlideOver projectId={projectId} agent={watched} onClose={() => setOpened(null)} />
    </article>
  );
}
