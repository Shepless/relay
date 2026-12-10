import { useMemo, useState } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import { StatusBadge } from '../ui/status-badge';
import { Switch } from '../ui/switch';
import { EVENT_LABEL, TriggerSheet, type Trigger, type TriggerSave } from './TriggerSheet';

const messageOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));
const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Which sheet is open: a new trigger, or the one being changed; null when none is. */
type Editing = { readonly trigger: Trigger | null } | null;

interface RowActions {
  readonly toggle: (trigger: Trigger, enabled: boolean) => void;
  readonly runNow: (trigger: Trigger) => void;
  readonly edit: (trigger: Trigger) => void;
  /** Asks to delete a trigger; null withdraws the question. */
  readonly confirm: (trigger: Trigger | null) => void;
  readonly remove: (trigger: Trigger) => void;
}

/** One trigger: what it starts and when, its last run, and its actions; Delete asks once first. */
function TriggerRow({ trigger, title, busy, confirming, actions }: { readonly trigger: Trigger; readonly title: string; readonly busy: boolean; readonly confirming: boolean; readonly actions: RowActions }) {
  return (
    <li className="flex min-w-0 flex-col gap-2 border-t px-3.5 py-3 sm:px-5">
      <div className="flex min-w-0 items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-medium" title={title}>{title}</span>
          <span className="truncate text-xs text-muted-foreground" title={trigger.cron ?? undefined}>
            {trigger.eventKind === null ? <span className="font-mono">{trigger.cron} UTC</span> : EVENT_LABEL[trigger.eventKind]}
          </span>
        </div>
        <Switch aria-label={`Enable ${title} trigger`} checked={trigger.enabled} disabled={busy} onCheckedChange={(enabled) => actions.toggle(trigger, enabled)} />
      </div>
      <p className="line-clamp-2 text-sm break-words text-muted-foreground">{trigger.objective}</p>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {trigger.lastFiredAt === null ? <StatusBadge tone="planned">Never run</StatusBadge> : <StatusBadge tone="completed">Ran {when(trigger.lastFiredAt)}</StatusBadge>}
        <span className="ml-auto flex flex-wrap items-center gap-1">
          {confirming ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => actions.confirm(null)}>Keep</Button>
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => actions.remove(trigger)}>Confirm delete</Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => actions.runNow(trigger)}>Run now</Button>
              <Button size="sm" variant="ghost" onClick={() => actions.edit(trigger)}>Edit</Button>
              <Button size="sm" variant="ghost" className="text-destructive" onClick={() => actions.confirm(trigger)}>Delete</Button>
            </>
          )}
        </span>
      </div>
    </li>
  );
}

/** The thinking workflows in effect for the project: the only ones a trigger may start. */
function useThinkingWorkflows(projectId: string): readonly { readonly slug: string; readonly title: string }[] {
  const rows = useLastReady(useView({ name: 'projectWorkflows', projectId }))?.workflows;
  return useMemo(() => rows?.flatMap(({ workflow }) => (workflow.kind === 'thinking' ? [{ slug: workflow.slug, title: workflow.title }] : [])) ?? [], [rows]);
}

/** Every change this tab sends, for one project: what is busy, how the last one ended, and the Delete being asked about. */
function useTriggerCalls(projectId: string, open: (trigger: Trigger | null) => void) {
  const socket = useTransport();
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ readonly ok: boolean; readonly text: string } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  /** Runs one call; `key` names what is busy, and a refusal reaches `fail` with `failed` leading its text. */
  const run = async (key: string, call: () => Promise<unknown>, failed: string, fail: (text: string) => void, done?: string): Promise<boolean> => {
    setBusy(key);
    setOutcome(null);
    try {
      await call();
      if (done !== undefined) setOutcome({ ok: true, text: done });
      return true;
    } catch (error) {
      fail(`${failed}: ${messageOf(error)}`);
      return false;
    } finally {
      setBusy(null);
    }
  };
  const act = (trigger: Trigger, call: () => Promise<unknown>, failed: string, done?: string) =>
    void run(trigger.triggerId, call, failed, (text) => setOutcome({ ok: false, text }), done);
  const actions: RowActions = {
    toggle: (trigger, enabled) => act(trigger, () => socket.call('triggers.toggle', { triggerId: trigger.triggerId, enabled }, projectId), 'Not changed'),
    runNow: (trigger) => act(trigger, () => socket.call('triggers.test', { triggerId: trigger.triggerId }, projectId), 'Not started', 'Run started'),
    remove: (trigger) => {
      setRemoving(null);
      act(trigger, () => socket.call('triggers.remove', { triggerId: trigger.triggerId }, projectId), 'Not deleted');
    },
    edit: open,
    confirm: (trigger) => setRemoving(trigger?.triggerId ?? null),
  };
  /** Saves from the sheet: a refusal is its to show (`fail`), so the sheet stays for another try. */
  const save = (trigger: TriggerSave, fail: (text: string) => void) => run('save', () => socket.call('triggers.save', trigger, projectId), 'Not saved', fail);
  return { busy, outcome, removing, actions, save };
}

/** What stands in the list's place before it is read, or when there is nothing in it. */
function Placeholder({ read, empty }: { readonly read: { readonly status: string; readonly message?: string }; readonly empty: boolean }) {
  if (empty) return <p className="border-t px-3.5 py-3 text-sm text-muted-foreground sm:px-5">No triggers yet. Add one to start a workflow on an event or a schedule.</p>;
  return (
    <div className="border-t px-3.5 py-3 sm:px-5">
      {read.status === 'error' ? <p role="alert" className="text-sm text-destructive">Could not read triggers: {read.message}</p> : <div className="h-6 w-32 animate-pulse rounded bg-muted" />}
    </div>
  );
}

/**
 * A project's triggers: what starts a thinking workflow by itself, on an event or a UTC schedule. Every change is
 * sent for this project and shown only once the `triggers` view carries it.
 */
export function ProjectTriggers({ projectId }: { readonly projectId: string }) {
  const view = useView({ name: 'triggers', projectId });
  const triggers = useLastReady(view)?.triggers;
  const workflows = useThinkingWorkflows(projectId);
  const [editing, setEditing] = useState<Editing>(null);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const open = (trigger: Trigger | null) => {
    setSheetError(null);
    setEditing({ trigger });
  };
  const calls = useTriggerCalls(projectId, open);
  const save = async (trigger: TriggerSave) => {
    setSheetError(null);
    if (await calls.save(trigger, setSheetError)) setEditing(null);
  };
  const titleOf = (slug: string): string => workflows.find((workflow) => workflow.slug === slug)?.title ?? slug;
  return (
    <Card role="region" aria-label="Triggers" className="gap-0 overflow-hidden py-0">
      <div className="flex min-w-0 items-center gap-3 px-3.5 py-3.5 sm:px-5">
        <h2 className="flex-1 text-sm font-semibold">Triggers</h2>
        <Button size="sm" variant="outline" onClick={() => open(null)}>Add trigger</Button>
      </div>
      {(triggers === undefined || triggers.length === 0) && <Placeholder read={view} empty={triggers !== undefined} />}
      <ul>
        {triggers?.map((trigger) => (
          <TriggerRow key={trigger.triggerId} trigger={trigger} title={titleOf(trigger.workflowSlug)} busy={calls.busy !== null} confirming={calls.removing === trigger.triggerId} actions={calls.actions} />
        ))}
      </ul>
      {calls.outcome !== null && (
        <p role={calls.outcome.ok ? 'status' : 'alert'} aria-live="polite" className={cn('border-t px-3.5 py-3 text-sm break-words sm:px-5', calls.outcome.ok ? 'text-muted-foreground' : 'text-destructive')}>{calls.outcome.text}</p>
      )}
      {editing !== null && (
        <TriggerSheet key={editing.trigger?.triggerId ?? 'new'} editing={editing.trigger} workflows={workflows} busy={calls.busy === 'save'} error={sheetError} onSave={(trigger) => void save(trigger)} onClose={() => setEditing(null)} />
      )}
    </Card>
  );
}
