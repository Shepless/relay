import type { TriggerId } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { firesText, lastRunTone, TriggerOutputPane, UnreadDot } from '../components/TriggerOutputPane';
import { TriggerSheet, useThinkingWorkflows, type Trigger, type TriggerPrefill, type TriggerSave } from '../components/TriggerSheet';
import { Button, IconButton } from '../components/relay/Button';
import { Banner, Skeleton } from '../components/relay/Extras';
import { Switch } from '../components/relay/Form';
import { Icon } from '../components/relay/Icon';
import { Row, Text } from '../components/relay/Layout';
import { EmptyState, Panel, PanelRow, StatusRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot, type StatusTone } from '../components/relay/Status';
import { Page, Rail, RailItem } from '../components/relay/Templates';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

/**
 * Triggers (`#/triggers`): what starts a thinking workflow by itself, on an event or a UTC schedule, and what each run
 * of it found. A master-detail split on desktop; on a phone the list drills into one trigger and Back returns. The
 * chosen trigger lives in the URL (`?trigger=<id>`), so Back, Forward and bookmarks restore it.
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

/** Which trigger is shown: the chosen one; a deleted or unchosen one falls back to the first on desktop, and to the list on a phone. */
function useSelection(projectId: string, triggers: readonly Trigger[] | null, phone: boolean) {
  const requested = useLocation().params.get('trigger');
  const chosen = triggers?.find((trigger) => trigger.triggerId === requested);
  const shown = phone ? chosen : (chosen ?? triggers?.[0]);
  // a desktop pick only moves the highlight, so it replaces the entry; a phone's drill-in is a step Back returns from
  const choose = (triggerId: TriggerId) => navigate(projectHref(projectId, 'triggers', { trigger: triggerId }), { replace: !phone });
  return { shown, choose };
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

function ProjectTriggersScreen({ projectId, onRetry }: { readonly projectId: string; readonly onRetry: () => void }) {
  const view = useView({ name: 'triggers', projectId });
  const triggers = useLastReady(view)?.triggers ?? null;
  const workflows = useThinkingWorkflows(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const changes = useTriggerChanges(projectId);
  const selection = useSelection(projectId, triggers, phone);
  const sheets = useSheet(changes, workflows, selection.choose);
  const workflowTitle = (slug: string): string => workflows.find((workflow) => workflow.slug === slug)?.title ?? slug;
  const onNew = () => sheets.open({ editing: null, prefill: null });
  const listed = triggers !== null && triggers.length > 0;
  let body: ReactNode;
  if (listed) body = <Browser projectId={projectId} triggers={triggers} shown={selection.shown} phone={phone} workflowTitle={workflowTitle} changes={changes} onChoose={selection.choose} onEdit={(trigger) => sheets.open({ editing: trigger, prefill: null })} />;
  else if (triggers !== null) body = <Welcome onNew={onNew} onStarter={sheets.startFrom} />;
  else body = view.status === 'error' ? <ReadFailure message={view.message} onRetry={onRetry} /> : <Loading phone={phone} />;
  return (
    <>
      {/* an opened trigger on a phone has its own header (the DrillPage's) */}
      {!(phone && selection.shown !== undefined) && <PageHeader title="Triggers" actions={listed ? <NewTrigger phone={phone} onNew={onNew} /> : undefined} />}
      {changes.toggleError !== null && <Banner icon="circle-alert"><span role="alert" className="text-destructive">{changes.toggleError}</span></Banner>}
      {body}
      <SheetHost sheets={sheets} workflows={workflows} changes={changes} />
    </>
  );
}

/** New trigger, once there is a list to add to (the welcome page has its own). */
function NewTrigger({ phone, onNew }: { readonly phone: boolean; readonly onNew: () => void }) {
  if (phone) return <IconButton icon="plus" label="New trigger" size="touch" onClick={onNew} />;
  return <Button icon="plus" onClick={onNew}>New trigger</Button>;
}

/** The add/edit sheet while one is open, mounted per trigger so each opening starts from its saved values. */
function SheetHost({ sheets, workflows, changes }: { readonly sheets: ReturnType<typeof useSheet>; readonly workflows: Workflows; readonly changes: ReturnType<typeof useTriggerChanges> }) {
  const { sheet } = sheets;
  if (sheet === null) return null;
  return (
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
  );
}

interface BrowserProps {
  readonly projectId: string;
  readonly triggers: readonly Trigger[];
  readonly shown: Trigger | undefined;
  readonly phone: boolean;
  readonly workflowTitle: (slug: string) => string;
  readonly changes: ReturnType<typeof useTriggerChanges>;
  readonly onChoose: (triggerId: TriggerId) => void;
  readonly onEdit: (trigger: Trigger) => void;
}

/** The list rail beside the shown trigger on a desktop; on a phone, the list or the opened trigger. */
function Browser({ projectId, triggers, shown, phone, workflowTitle, changes, onChoose, onEdit }: BrowserProps) {
  const titleOf = (trigger: Trigger): string => trigger.name || workflowTitle(trigger.workflowSlug);
  if (phone && shown === undefined) return <TriggerPanel triggers={triggers} titleOf={titleOf} changes={changes} onChoose={onChoose} />;
  const rail = <TriggerRail triggers={triggers} selectedId={shown?.triggerId ?? null} titleOf={titleOf} changes={changes} onChoose={onChoose} />;
  if (shown === undefined) return null;
  return (
    <TriggerOutputPane
      key={shown.triggerId}
      projectId={projectId}
      trigger={shown}
      title={titleOf(shown)}
      workflowTitle={workflowTitle(shown.workflowSlug)}
      phone={phone}
      rail={rail}
      onEdit={() => onEdit(shown)}
    />
  );
}

function ReadFailure({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <Page>
      <Panel tone="failed">
        <PanelRow>
          <p role="alert" className="small m-0 min-w-0 flex-1 break-words text-destructive">Could not read triggers: {message}</p>
          <Button size="sm" onClick={onRetry}>Retry</Button>
        </PanelRow>
      </Panel>
    </Page>
  );
}

const LIST_STYLE = 'border-0 tabular-nums [&>div]:divide-y-0';

function Loading({ phone }: { readonly phone: boolean }) {
  return (
    <Page>
      <div role="status" aria-label="Loading triggers" aria-busy="true">
        <Panel className={LIST_STYLE}>
          {[0, 1, 2].map((index) => (
            <PanelRow key={index} touch={phone}>
              <Skeleton className="size-1.5 rounded-full" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-3 w-2/5" />
                <Skeleton className="h-3 w-3/5" />
              </div>
              <Skeleton className="h-5 w-9 rounded-full" />
            </PanelRow>
          ))}
        </Panel>
      </div>
    </Page>
  );
}

/** No triggers yet: what they are, New trigger, and four starters that open the sheet prefilled. */
function Welcome({ onNew, onStarter }: { readonly onNew: () => void; readonly onStarter: (starter: Starter) => void }) {
  return (
    <Page width="narrow">
      <EmptyState icon="zap" title="No triggers yet" description="A trigger starts a thinking workflow by itself, on an event or a schedule, and keeps what it found here." action={<Button variant="primary" icon="plus" onClick={onNew}>New trigger</Button>} />
      <Panel className={LIST_STYLE} title="Start from an example">
        {STARTERS.map((starter) => <StatusRow key={starter.title} icon="zap" title={starter.title} meta={starter.detail} onClick={() => onStarter(starter)} />)}
      </Panel>
    </Page>
  );
}

/** A disabled trigger reads as parked; an enabled one by how its last run went (never run reads as planned). */
const toneOf = (trigger: Trigger): StatusTone => (trigger.enabled ? lastRunTone(trigger) : 'archived');

interface TriggerListProps {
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

/** A desktop's rail: each trigger's status dot, title, unread cue, what fires it, and its Enable switch. */
function TriggerRail({ triggers, selectedId, titleOf, changes, onChoose }: TriggerListProps & { readonly selectedId: TriggerId | null }) {
  return (
    <Rail label="Triggers" count={triggers.length}>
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

/** A phone's list: one panel, each row with its Enable switch, opening the trigger. */
function TriggerPanel({ triggers, titleOf, changes, onChoose }: TriggerListProps) {
  return (
    <Page>
      <Panel className={LIST_STYLE}>
        {triggers.map((trigger) => {
          const title = titleOf(trigger);
          return (
            <PanelRow key={trigger.triggerId} touch onClick={() => onChoose(trigger.triggerId)}>
              <StatusDot tone={toneOf(trigger)} />
              <TriggerText trigger={trigger} title={title} />
              <Switch touch aria-label={`Enable ${title}`} checked={trigger.enabled} disabled={changes.toggling === trigger.triggerId} onCheckedChange={(enabled) => changes.toggle(trigger, enabled)} />
              <Icon name="chevron-right" className="text-muted-foreground" />
            </PanelRow>
          );
        })}
      </Panel>
    </Page>
  );
}
