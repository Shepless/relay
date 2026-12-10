import type { TriggerId } from '@relay-v3/contract';
import { ChevronLeft, Plus, Zap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { firesText, lastRunTone, TriggerOutputPane, UnreadDot } from '../components/TriggerOutputPane';
import { TriggerSheet, useThinkingWorkflows, type Trigger, type TriggerPrefill, type TriggerSave } from '../components/TriggerSheet';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Button } from '../ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { cn } from '../ui/cn';
import { Skeleton } from '../ui/skeleton';
import { StatusDot } from '../ui/status-dot';
import { Switch } from '../ui/switch';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { WorkTypeIcon } from '../ui/work-type-badge';

const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));

/**
 * Triggers (`#/triggers`): what starts a thinking workflow by itself, on an event or a UTC schedule, and what each run
 * of it found. A master-detail split on desktop; on a phone the list drills into one trigger and Back returns.
 */
export function Triggers({ projectId }: { readonly projectId: string | null }) {
  const [attempt, setAttempt] = useState(0);
  if (projectId === null) {
    return (
      <div className="p-4 md:p-8">
        <Card>
          <CardHeader>
            <CardTitle>Triggers</CardTitle>
            <CardDescription>Choose a project in the sidebar to see its triggers.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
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
function useSelection(triggers: readonly Trigger[] | null, phone: boolean) {
  const [selectedId, setSelectedId] = useState<TriggerId | null>(null);
  const [drilled, setDrilled] = useState(false);
  const chosen = triggers?.find((trigger) => trigger.triggerId === selectedId);
  const shown = phone ? (drilled ? chosen : undefined) : (chosen ?? triggers?.[0]);
  const choose = (triggerId: TriggerId) => {
    setSelectedId(triggerId);
    setDrilled(true);
  };
  return { shown, choose, select: setSelectedId, back: () => setDrilled(false) };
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
  const selection = useSelection(triggers, phone);
  const sheets = useSheet(changes, workflows, selection.select);
  const workflowTitle = (slug: string): string => workflows.find((workflow) => workflow.slug === slug)?.title ?? slug;
  const onNew = () => sheets.open({ editing: null, prefill: null });
  const listed = triggers !== null && triggers.length > 0;
  let body: ReactNode;
  if (listed) body = <Browser projectId={projectId} triggers={triggers} shown={selection.shown} phone={phone} workflowTitle={workflowTitle} changes={changes} onChoose={selection.choose} onEdit={(trigger) => sheets.open({ editing: trigger, prefill: null })} />;
  else if (triggers !== null) body = <Welcome onNew={onNew} onStarter={sheets.startFrom} />;
  else body = view.status === 'error' ? <ReadFailure message={view.message} onRetry={onRetry} /> : <Loading />;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      {phone && selection.shown !== undefined ? <BackBar onBack={selection.back} /> : <TitleBar onNew={listed ? onNew : null} />}
      {changes.toggleError !== null && <p role="alert" className="shrink-0 border-b px-4 py-2 text-sm break-words text-destructive">{changes.toggleError}</p>}
      {body}
      <SheetHost sheets={sheets} workflows={workflows} changes={changes} />
    </div>
  );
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

/** The list beside the shown trigger's output on desktop; on a phone, one or the other. */
function Browser({ projectId, triggers, shown, phone, workflowTitle, changes, onChoose, onEdit }: BrowserProps) {
  const titleOf = (trigger: Trigger): string => trigger.name || workflowTitle(trigger.workflowSlug);
  const pane = shown !== undefined && (
    <TriggerOutputPane
      key={shown.triggerId}
      projectId={projectId}
      trigger={shown}
      title={titleOf(shown)}
      workflowTitle={workflowTitle(shown.workflowSlug)}
      toggling={changes.toggling === shown.triggerId}
      onToggle={(enabled) => changes.toggle(shown, enabled)}
      onEdit={() => onEdit(shown)}
    />
  );
  const list = <TriggerList triggers={triggers} selectedId={shown?.triggerId ?? null} titleOf={titleOf} workflowTitle={workflowTitle} changes={changes} onChoose={onChoose} />;
  if (phone) return pane || list;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="flex w-80 shrink-0 flex-col overflow-y-auto border-r lg:w-96">{list}</div>
      {pane}
    </div>
  );
}

/** The screen's title, and New trigger once there is a list to add to (the welcome card has its own). */
function TitleBar({ onNew }: { readonly onNew: (() => void) | null }) {
  return (
    <div className="flex shrink-0 items-center gap-3 border-b px-4 py-3">
      <h1 className="flex-1 text-lg font-semibold">Triggers</h1>
      {onNew !== null && (
        <Button size="sm" onClick={onNew}>
          <Plus />
          New trigger
        </Button>
      )}
    </div>
  );
}

/** On a phone, a trigger's detail returns to the list. */
function BackBar({ onBack }: { readonly onBack: () => void }) {
  return (
    <div className="sticky top-0 z-10 flex shrink-0 items-center border-b bg-background px-2 py-1.5">
      <Button variant="ghost" size="sm" onClick={onBack}>
        <ChevronLeft />
        Triggers
      </Button>
    </div>
  );
}

function ReadFailure({ message, onRetry }: { readonly message: string; readonly onRetry: () => void }) {
  return (
    <div role="alert" className="m-4 flex min-w-0 flex-wrap items-center gap-3 rounded-md border px-4 py-3 text-sm text-destructive">
      <span className="min-w-0 flex-1 break-words">Could not read triggers: {message}</span>
      <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>
    </div>
  );
}

function Loading() {
  return (
    <div aria-label="Loading triggers" className="flex min-h-0 min-w-0 flex-1">
      <div className="flex w-full flex-col gap-2 p-3 md:w-80 md:border-r lg:w-96">
        {[0, 1, 2].map((index) => <Skeleton key={index} className="h-14 w-full" />)}
      </div>
      <div className="hidden min-w-0 flex-1 flex-col gap-3 p-4 md:flex">
        <Skeleton className="h-8 w-1/2" />
        <Skeleton className="h-40 w-full" />
      </div>
    </div>
  );
}

/** No triggers yet: what they are, New trigger, and three starters that open the sheet prefilled. */
function Welcome({ onNew, onStarter }: { readonly onNew: () => void; readonly onStarter: (starter: Starter) => void }) {
  return (
    <div className="flex min-w-0 flex-1 justify-center overflow-y-auto p-4 md:p-8">
      <Card className="h-fit w-full max-w-xl items-center gap-4 p-6 text-center">
        <span className="flex size-12 items-center justify-center rounded-xl bg-primary/14 text-primary">
          <Zap className="size-6" aria-hidden />
        </span>
        <div className="flex flex-col gap-1">
          <h2 className="text-base font-semibold">No triggers yet</h2>
          <p className="text-sm text-muted-foreground">A trigger starts a thinking workflow by itself, on an event or a schedule, and keeps what it found here.</p>
        </div>
        <Button onClick={onNew}>
          <Plus />
          New trigger
        </Button>
        <ul aria-label="Starter examples" className="flex w-full min-w-0 flex-col gap-2">
          {STARTERS.map((starter) => (
            <li key={starter.title} className="min-w-0">
              <Button variant="outline" className="h-auto w-full min-w-0 flex-col items-start gap-0.5 px-3 py-2.5 text-left whitespace-normal" onClick={() => onStarter(starter)}>
                <span className="font-medium">{starter.title}</span>
                <span className="text-xs font-normal text-muted-foreground">{starter.detail}</span>
              </Button>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

interface TriggerListProps {
  readonly triggers: readonly Trigger[];
  readonly selectedId: TriggerId | null;
  readonly titleOf: (trigger: Trigger) => string;
  readonly workflowTitle: (slug: string) => string;
  readonly changes: Pick<ReturnType<typeof useTriggerChanges>, 'toggling' | 'toggle'>;
  readonly onChoose: (triggerId: TriggerId) => void;
}

/** Each trigger: its workflow, how its last run went, its title, unread cue, what fires it, and its Enable switch. */
function TriggerList({ triggers, selectedId, titleOf, workflowTitle, changes, onChoose }: TriggerListProps) {
  return (
    <ul aria-label="Triggers" className="flex min-w-0 flex-col gap-1 p-2">
      {triggers.map((trigger) => {
        const title = titleOf(trigger);
        const selected = trigger.triggerId === selectedId;
        return (
          <li key={trigger.triggerId} className={cn('flex min-w-0 items-center gap-2 rounded-md pr-2', selected && 'bg-primary/14')}>
            <Button variant="ghost" aria-current={selected ? 'true' : undefined} className={cn('h-auto min-w-0 flex-1 justify-start gap-3 px-2 py-2 text-left font-normal', selected && 'hover:bg-transparent')} onClick={() => onChoose(trigger.triggerId)}>
              <WorkTypeIcon slug={trigger.workflowSlug} kind="thinking" title={workflowTitle(trigger.workflowSlug)} size="md" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <StatusDot tone={lastRunTone(trigger)} />
                  <span className={cn('truncate text-sm font-medium', !trigger.enabled && 'text-muted-foreground')} title={title}>{title}</span>
                  {trigger.unread && <UnreadDot />}
                </span>
                <span className="truncate text-xs text-muted-foreground">{firesText(trigger)}</span>
                {trigger.name !== '' && <span className="truncate text-xs text-muted-foreground">{workflowTitle(trigger.workflowSlug)}</span>}
              </span>
            </Button>
            <Switch aria-label={`Enable ${title}`} checked={trigger.enabled} disabled={changes.toggling === trigger.triggerId} onCheckedChange={(enabled) => changes.toggle(trigger, enabled)} />
          </li>
        );
      })}
    </ul>
  );
}
