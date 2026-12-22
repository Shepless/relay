import type { RunId, TriggerId } from '@relay-v3/contract';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  firesText,
  isTriggerLive,
  lastRunTone,
  TriggerDeleteModal,
  TriggerDetailHeader,
  TriggerMobileFooter,
  TriggerOutputPane,
  TriggerRunDetail,
  UnreadDot,
  useMarkRead,
  useTriggerActions,
  useTriggerRuns,
} from '../components/TriggerOutputPane';
import { TriggerSheet, useThinkingWorkflows, type Trigger, type TriggerPrefill, type TriggerSave } from '../components/TriggerSheet';
import { Button, IconButton } from '../components/relay/Button';
import { Banner, Skeleton } from '../components/relay/Extras';
import { Switch } from '../components/relay/Form';
import { Row, Text } from '../components/relay/Layout';
import { DrillPage, MobileBody } from '../components/relay/Mobile';
import { EmptyState, FlatGroup, FlatList, FlatListRow, StatusRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot, type StatusTone } from '../components/relay/Status';
import { MasterDetail, Rail, RailItem } from '../components/relay/Templates';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ExitPresence } from '../ui/presence';

/**
 * Triggers (`#/triggers`): 3-level drill matching Work (`Triggers → Trigger → Run`).
 * Desktop keeps the Triggers rail docked while drilling `?trigger=<id>&run=<runId>` inline via `MasterDetail`'s `drill`
 * prop; phones push Level 2 (`?trigger=<id>`) and Level 3 (`&run=<runId>`) `DrillPage` views with one `44px` `TopBar`.
 */
export function Triggers({ projectId }: { readonly projectId: string }) {
  const [attempt, setAttempt] = useState(0);
  // Retry mounts the screen afresh, which subscribes to the `triggers` view again
  return <ProjectTriggersScreen key={`${projectId}:${attempt}`} projectId={projectId} onRetry={() => setAttempt((count) => count + 1)} />;
}

/** A starter example: a common trigger the owner opens prefilled, then checks and saves (or not). */
interface Starter {
  readonly title: string;
  readonly detail: string;
  /** The workflow it is meant for; the project's first thinking workflow stands in where it has none such. */
  readonly workflowSlug: string;
  readonly prefill: Omit<TriggerPrefill, 'name' | 'workflowSlug'>;
}

const STARTERS: readonly Starter[] = [
  {
    title: 'Baseline failure triage', detail: 'When the baseline check fails, find the culprit and propose a fix.', workflowSlug: 'research',
    prefill: { eventKind: 'baseline_failed', cron: null, cooldownMs: 900_000, objective: 'The baseline check failed: find the first failing test and the commit that broke it, and propose the smallest fix.' },
  },
  {
    title: 'Preview health watch', detail: 'When the preview turns unhealthy, find out why.', workflowSlug: 'research',
    prefill: { eventKind: 'preview_unhealthy', cron: null, cooldownMs: 900_000, objective: 'The preview turned unhealthy: find out why from its logs and the latest changes, and propose a fix.' },
  },
  {
    title: 'Weekly architecture check', detail: 'Every Monday at 09:00 UTC, review the week for drift.', workflowSlug: 'architecture',
    prefill: { eventKind: null, cron: '0 9 * * 1', cooldownMs: 0, objective: "Review this week's changes for architectural drift, dead code and missed reuse, and list what to fix." },
  },
  {
    title: 'Living Doc drift', detail: 'After a release ships, check the Living Docs still match the code.', workflowSlug: 'research',
    prefill: { eventKind: 'release_shipped', cron: null, cooldownMs: 0, objective: 'A release just shipped: compare the Living Docs with the released code, and list each doc that has drifted and what to change.' },
  },
];

/** Which sheet is open: a trigger being changed, or a new one (blank or from a starter); null when none is. */
type Sheet = { readonly editing: Trigger | null; readonly prefill: TriggerPrefill | null } | null;

/** Saving from the sheet and the Enable switches: what is busy, and why the last change failed. */
function useTriggerChanges(projectId: string) {
  const socket = useTransport();
  const [toggling, setToggling] = useState<TriggerId | null>(null);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const toggle = (trigger: Trigger, enabled: boolean) => {
    setToggling(trigger.triggerId);
    setToggleError(null);
    socket.call('triggers.toggle', { triggerId: trigger.triggerId, enabled }, projectId).then(
      () => setToggling(null),
      (failure: unknown) => {
        setToggling(null);
        setToggleError(`Not changed: ${messageOf(failure)}`);
      },
    );
  };
  /** Saves; answers the trigger's id, or null when refused (the sheet shows why and stays for another try). */
  const save = async (trigger: TriggerSave): Promise<TriggerId | null> => {
    setSaving(true);
    setSaveError(null);
    try {
      return (await socket.call('triggers.save', trigger, projectId)).triggerId;
    } catch (failure) {
      setSaveError(`Not saved: ${messageOf(failure)}`);
      return null;
    } finally {
      setSaving(false);
    }
  };
  return { toggling, toggleError, toggle, saving, saveError, clearSaveError: () => setSaveError(null), save };
}

/** Which trigger and run are shown from `?trigger=<id>&run=<runId>`. Desktop falls back to the first trigger; phone stays at the list. */
function useSelection(projectId: string, triggers: readonly Trigger[] | null, phone: boolean) {
  const params = useLocation().params;
  const requested = params.get('trigger');
  const requestedRun = params.get('run');
  const chosen = triggers?.find((trigger) => trigger.triggerId === requested);
  const shown = phone ? chosen : (chosen ?? triggers?.[0]);
  const selectedRunId = shown !== undefined && requestedRun !== null && requestedRun !== '' && (chosen !== undefined || !phone) ? requestedRun : null;
  // a desktop pick only moves the highlight, so it replaces the entry; a phone's drill-in is a step Back returns from
  const chooseTrigger = (triggerId: TriggerId) => navigate(projectHref(projectId, 'triggers', { trigger: triggerId }), { replace: !phone });
  const openRun = (triggerId: TriggerId, runId: RunId) => navigate(projectHref(projectId, 'triggers', { trigger: triggerId, run: runId }));
  const closeRun = (triggerId: TriggerId) => navigate(projectHref(projectId, 'triggers', { trigger: triggerId }));
  const backToList = () => navigate(projectHref(projectId, 'triggers'));
  return { shown, selectedRunId, chooseTrigger, openRun, closeRun, backToList };
}

type Workflows = ReturnType<typeof useThinkingWorkflows>;

/** The add/edit sheet: which is open, opening it blank, for a trigger or from a starter, and saving (a new trigger is then selected). */
function useSheet(changes: ReturnType<typeof useTriggerChanges>, workflows: Workflows, select: (triggerId: TriggerId) => void) {
  const [sheet, setSheet] = useState<Sheet>(null);
  const open = (next: NonNullable<Sheet>) => {
    changes.clearSaveError();
    setSheet(next);
  };
  const startFrom = (starter: Starter) => {
    const workflowSlug = workflows.some((workflow) => workflow.slug === starter.workflowSlug) ? starter.workflowSlug : (workflows[0]?.slug ?? starter.workflowSlug);
    open({ editing: null, prefill: { ...starter.prefill, name: starter.title, workflowSlug } });
  };
  const save = async (trigger: TriggerSave) => {
    const saved = await changes.save(trigger);
    if (saved === null) return;
    setSheet(null);
    select(saved);
  };
  return { sheet, open, startFrom, save, close: () => setSheet(null) };
}

function TriggersTopHeader({ phone, listed, showDrill, onNew }: {
  readonly phone: boolean;
  readonly listed: boolean;
  readonly showDrill: boolean;
  readonly onNew: () => void;
}) {
  // On mobile, Level 2 and Level 3 render their own DrillPage TopBar headers.
  if (phone && listed && showDrill) return null;
  return <PageHeader title="Triggers" actions={phone && listed ? <IconButton icon="plus" label="New trigger" size="md" onClick={onNew} /> : undefined} />;
}

function ProjectTriggersScreen({ projectId, onRetry }: { readonly projectId: string; readonly onRetry: () => void }) {
  const view = useView({ name: 'triggers', projectId });
  const triggers = useLastReady(view)?.triggers ?? null;
  const workflows = useThinkingWorkflows(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const lastMobilePick = useRef<TriggerId | null>(null);
  const changes = useTriggerChanges(projectId);
  const selection = useSelection(projectId, triggers, phone);
  const sheets = useSheet(changes, workflows, selection.chooseTrigger);
  const workflowTitle = (slug: string): string => workflows.find((workflow) => workflow.slug === slug)?.title ?? slug;
  const onNew = () => sheets.open({ editing: null, prefill: null });
  const listed = triggers !== null && triggers.length > 0;
  let body: ReactNode;
  if (listed) {
    body = (
      <Browser
        onNew={onNew}
        projectId={projectId}
        triggers={triggers}
        selection={selection}
        phone={phone}
        lastMobilePick={lastMobilePick}
        workflowTitle={workflowTitle}
        changes={changes}
        onEdit={(trigger) => sheets.open({ editing: trigger, prefill: null })}
      />
    );
  } else if (triggers !== null) {
    body = <Welcome onNew={onNew} onStarter={sheets.startFrom} />;
  } else {
    body = view.status === 'error' ? <ReadFailure message={view.message} onRetry={onRetry} /> : <Loading phone={phone} />;
  }
  return (
    <>
      <TriggersTopHeader phone={phone} listed={listed} showDrill={selection.shown !== undefined} onNew={onNew} />
      {changes.toggleError !== null && <Banner icon="circle-alert"><span role="alert" className="text-destructive">{changes.toggleError}</span></Banner>}
      {body}
      <SheetHost sheets={sheets} workflows={workflows} changes={changes} />
    </>
  );
}

/** The add/edit sheet while one is open, mounted per trigger so each opening starts from its saved values. */
function SheetHost({ sheets, workflows, changes }: { readonly sheets: ReturnType<typeof useSheet>; readonly workflows: Workflows; readonly changes: ReturnType<typeof useTriggerChanges> }) {
  return (
    <ExitPresence value={sheets.sheet}>
      {(sheet) => (
        <TriggerSheet
          key={sheet.editing?.triggerId ?? 'new'}
          editing={sheet.editing}
          prefill={sheet.prefill}
          workflows={workflows}
          busy={changes.saving}
          error={changes.saveError}
          onSave={(trigger) => void sheets.save(trigger)}
          onClose={sheets.close}
        />
      )}
    </ExitPresence>
  );
}

interface BrowserProps {
  readonly onNew: () => void;
  readonly projectId: string;
  readonly triggers: readonly Trigger[];
  readonly selection: ReturnType<typeof useSelection>;
  readonly phone: boolean;
  readonly lastMobilePick: { current: TriggerId | null };
  readonly workflowTitle: (slug: string) => string;
  readonly changes: ReturnType<typeof useTriggerChanges>;
  readonly onEdit: (trigger: Trigger) => void;
}

/** Coordinates desktop `MasterDetail` (with inline `drill`) and mobile 2-push `DrillPage` stack over one selected trigger. */
function Browser(props: BrowserProps) {
  const { shown } = props.selection;
  if (shown === undefined) return <MobileTriggerList {...props} />;
  return <SelectedTriggerBrowser {...props} trigger={shown} />;
}

function SelectedTriggerBrowser({ onNew, projectId, triggers, selection, phone, workflowTitle, changes, onEdit, trigger }: BrowserProps & { readonly trigger: Trigger }) {
  const titleOf = (each: Trigger): string => each.name || workflowTitle(each.workflowSlug);
  const title = titleOf(trigger);
  const wfTitle = workflowTitle(trigger.workflowSlug);
  const history = useTriggerRuns(projectId, trigger);
  const read = useMarkRead(projectId, trigger);
  const actions = useTriggerActions(projectId, trigger, history.reload);
  const live = isTriggerLive(trigger, history.runs);
  const onOpenRun = (runId: RunId) => selection.openRun(trigger.triggerId, runId);
  const onCloseRun = () => selection.closeRun(trigger.triggerId);
  const edit = () => onEdit(trigger);

  if (phone) {
    if (selection.selectedRunId !== null) {
      return (
        <TriggerRunDetail
          projectId={projectId}
          triggerTitle={title}
          runId={selection.selectedRunId}
          history={history}
          phone
          onBack={onCloseRun}
          renderShell={({ header, footer, body }) => (
            <DrillPage flush title={title} backLabel={title} backTo={projectHref(projectId, 'triggers', { trigger: trigger.triggerId })} header={header} footer={footer}>
              {body}
            </DrillPage>
          )}
        />
      );
    }
    return (
      <DrillPage
        flush
        title={wfTitle}
        backLabel="Triggers"
        backTo={projectHref(projectId, 'triggers')}
        actions={<Switch touch aria-label={`Enable ${title}`} checked={trigger.enabled} disabled={changes.toggling === trigger.triggerId} onCheckedChange={(enabled) => changes.toggle(trigger, enabled)} />}
        header={<TriggerDetailHeader trigger={trigger} title={title} workflowTitle={wfTitle} actions={actions} live={live} onEdit={edit} />}
        footer={<TriggerMobileFooter actions={actions} live={live} onEdit={edit} />}
        overlays={<TriggerDeleteModal title={title} actions={actions} />}
      >
        <TriggerOutputPane trigger={trigger} actions={actions} read={read} history={history} onOpenRun={onOpenRun} />
      </DrillPage>
    );
  }

  const rail = (
    <TriggerRail
      triggers={triggers}
      selectedId={trigger.triggerId}
      titleOf={titleOf}
      changes={changes}
      onNew={onNew}
      onChoose={selection.chooseTrigger}
    />
  );
  const drill = selection.selectedRunId === null ? undefined : (
    <TriggerRunDetail key={selection.selectedRunId} projectId={projectId} triggerTitle={title} runId={selection.selectedRunId} history={history} phone={false} onBack={onCloseRun} />
  );
  return (
    <>
      <MasterDetail
        rail={rail}
        detailHeader={<TriggerDetailHeader key={trigger.triggerId} trigger={trigger} title={title} workflowTitle={wfTitle} actions={actions} live={live} embedded onEdit={edit} />}
        drill={drill}
      >
        <TriggerOutputPane key={trigger.triggerId} trigger={trigger} actions={actions} read={read} history={history} onOpenRun={onOpenRun} />
      </MasterDetail>
      <TriggerDeleteModal title={title} actions={actions} />
    </>
  );
}

/** Mobile Level 1: single `44px` `TopBar` over `MobileBody flush` + `FlatList` trigger rows with non-propagating switches. */
function MobileTriggerList({ triggers, workflowTitle, changes, selection, lastMobilePick }: BrowserProps) {
  const titleOf = (trigger: Trigger): string => trigger.name || workflowTitle(trigger.workflowSlug);
  const rowRefs = useRef(new Map<TriggerId, HTMLButtonElement>());
  useLayoutEffect(() => {
    if (lastMobilePick.current !== null) rowRefs.current.get(lastMobilePick.current)?.focus();
  }, [lastMobilePick]);
  return (
    <MobileBody flush>
      <FlatGroup label="Triggers" count={triggers.length} className="pb-4">
        <FlatList aria-label="Triggers">
          {triggers.map((trigger) => {
            const title = titleOf(trigger);
            return (
              <FlatListRow key={trigger.triggerId}>
                <div className="flex min-h-14 min-w-0 items-center gap-2 px-4 py-2">
                  <button
                    type="button"
                    ref={(el) => {
                      if (el) rowRefs.current.set(trigger.triggerId, el);
                      else rowRefs.current.delete(trigger.triggerId);
                    }}
                    onClick={() => {
                      lastMobilePick.current = trigger.triggerId;
                      selection.chooseTrigger(trigger.triggerId);
                    }}
                    className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-sm text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
                  >
                    <StatusDot tone={toneOf(trigger)} className="mt-1.5" />
                    <TriggerText trigger={trigger} title={title} />
                  </button>
                  <Switch
                    touch
                    aria-label={`Enable ${title}`}
                    checked={trigger.enabled}
                    disabled={changes.toggling === trigger.triggerId}
                    onCheckedChange={(enabled) => changes.toggle(trigger, enabled)}
                  />
                </div>
              </FlatListRow>
            );
          })}
        </FlatList>
      </FlatGroup>
    </MobileBody>
  );
}

function ReadFailure({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <EmptyState
        tone="error"
        icon="circle-alert"
        title="Could not read triggers"
        description={message}
        action={<Button onClick={onRetry}>Retry</Button>}
      />
    </div>
  );
}

function Loading({ phone }: { readonly phone: boolean }) {
  if (phone) {
    return (
      <MobileBody flush>
        <div role="status" aria-label="Loading triggers" aria-busy="true">
          <FlatGroup label="Triggers">
            <FlatList>
              {[0, 1, 2].map((index) => (
                <FlatListRow key={index}>
                  <div className="flex min-h-14 items-center gap-3 px-4 py-2">
                    <Skeleton className="size-1.5 rounded-full" />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <Skeleton className="h-3.5 w-2/5" />
                      <Skeleton className="h-3 w-3/5" />
                    </div>
                    <Skeleton className="h-5 w-9 rounded-full" />
                  </div>
                </FlatListRow>
              ))}
            </FlatList>
          </FlatGroup>
        </div>
      </MobileBody>
    );
  }
  return (
    <div role="status" aria-label="Loading triggers" aria-busy="true" className="flex min-h-0 flex-1 flex-col">
      <MasterDetail
        rail={(
          <Rail label="Triggers">
            {[0, 1, 2].map((index) => (
              <RailItem key={index}>
                <Skeleton className="mt-1.5 size-1.5 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-3/4" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
                <Skeleton className="h-5 w-8 rounded-full" />
              </RailItem>
            ))}
          </Rail>
        )}
        detailHeader={(
          <div className="flex flex-col gap-2">
            <Skeleton className="h-5 w-2/5" />
            <Skeleton className="h-3.5 w-3/5" />
          </div>
        )}
      >
        <Skeleton className="h-4 w-4/5" />
        <div className="flex flex-col gap-3 pt-2">
          {[0, 1, 2].map((index) => (
            <div key={index} className="flex items-center gap-3">
              <Skeleton className="size-4 rounded-full" />
              <Skeleton className="h-3.5 w-1/5" />
              <Skeleton className="h-3.5 flex-1" />
              <Skeleton className="h-3.5 w-1/6" />
            </div>
          ))}
        </div>
      </MasterDetail>
    </div>
  );
}

/** No triggers yet: what they are, New trigger, and four starters that open the sheet prefilled. */
function Welcome({ onNew, onStarter }: { readonly onNew: () => void; readonly onStarter: (starter: Starter) => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pt-4 pb-6 md:px-6 md:py-6">
      <div className="flex w-full shrink-0 flex-col gap-4 md:gap-6">
        <div className="px-4 md:px-0">
          <EmptyState icon="zap" title="No triggers yet" description="A trigger starts a thinking workflow by itself, on an event or a schedule, and keeps what it found here." action={<Button variant="primary" icon="plus" onClick={onNew}>New trigger</Button>} />
        </div>
        <FlatGroup label="Start from an example" count={STARTERS.length}>
          <FlatList aria-label="Start from an example">
            {STARTERS.map((starter) => (
              <FlatListRow key={starter.title}>
                <StatusRow icon="zap" title={starter.title} meta={starter.detail} onClick={() => onStarter(starter)} />
              </FlatListRow>
            ))}
          </FlatList>
        </FlatGroup>
      </div>
    </div>
  );
}

/** A disabled trigger reads as parked; an enabled one by how its last run went (never run reads as planned). */
const toneOf = (trigger: Trigger): StatusTone => (trigger.enabled ? lastRunTone(trigger) : 'archived');

interface TriggerRailProps {
  readonly selectedId: TriggerId;
  readonly onNew: () => void;
  readonly triggers: readonly Trigger[];
  readonly titleOf: (trigger: Trigger) => string;
  readonly changes: Pick<ReturnType<typeof useTriggerChanges>, 'toggling' | 'toggle'>;
  readonly onChoose: (triggerId: TriggerId) => void;
}

/** A trigger's title (with its unread cue) over what fires it. */
function TriggerText({ trigger, title }: { readonly trigger: Trigger; readonly title: string }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col tabular-nums">
      <Row gap={1}>
        <Text variant="label" truncate muted={!trigger.enabled}>{title}</Text>
        {trigger.unread && <UnreadDot />}
      </Row>
      <Text variant="small" muted truncate>{firesText(trigger)}</Text>
    </span>
  );
}

/** Desktop trigger rail: each trigger's status dot, title, unread cue, what fires it, and its Enable switch. */
function TriggerRail({ onNew, triggers, selectedId, titleOf, changes, onChoose }: TriggerRailProps) {
  return (
    <Rail label="Triggers" count={triggers.length} action={<Button variant="ghost" size="sm" icon="plus" onClick={onNew}>New trigger</Button>}>
      {triggers.map((trigger) => {
        const title = titleOf(trigger);
        return (
          <RailItem key={trigger.triggerId} selected={trigger.triggerId === selectedId} onClick={() => onChoose(trigger.triggerId)}>
            <StatusDot tone={toneOf(trigger)} className="mt-1.5" />
            <TriggerText trigger={trigger} title={title} />
            <Switch aria-label={`Enable ${title}`} checked={trigger.enabled} disabled={changes.toggling === trigger.triggerId} onCheckedChange={(enabled) => changes.toggle(trigger, enabled)} />
          </RailItem>
        );
      })}
    </Rail>
  );
}
