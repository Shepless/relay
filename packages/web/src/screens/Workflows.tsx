import { replaceSlotModel, workflowProblemDetails, type RpcInput, type Workflow, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState, type ComponentProps, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useProviders } from '../components/lead-chat-state';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Select } from '../components/relay/Form';
import { Skeleton } from '../components/relay/Extras';
import { Icon } from '../components/relay/Icon';
import { navigate, settingsOverlayHref, useLocation } from '../layouts/nav';
import { EmptyState } from '../components/relay/Panel';
import { StatusDot } from '../components/relay/Status';
import { CanvasPage } from '../components/relay/Templates';
import { SettingsModalChrome } from '../layouts/SettingsModal';
import { WorkflowCanvas } from '../components/workflow-canvas/WorkflowCanvas';
import { ConfirmWorkflowDialog, NewWorkflowDialog, ReplaceModelDialog } from '../components/workflow-canvas/WorkflowDialogs';
import { WorkflowDrawer } from '../components/workflow-canvas/WorkflowDrawer';
import { CallError, ModelBanner, ProblemBanner, ScopeBanner, type Fix, type Label, type Origin } from '../components/workflow-canvas/WorkflowNotices';
import type { CanvasEntity } from '../components/workflow-canvas/WorkflowNodes';
import { AddStepSheet, WorkflowPickerSheet, WorkflowRail, WorkflowRailShell } from '../components/workflow-canvas/WorkflowPalette';
import { DesktopToolbar, PhoneToolbar, type Removal } from '../components/workflow-canvas/WorkflowToolbar';
import {
  applyWorkflowEdit, formatWorkflowProblems, insertWorkflowStep, moveWorkflowStep, removeWorkflowStep, stepTitle,
} from '../components/workflow-canvas/workflow-model';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { UndoToast } from '../ui/undo-toast';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

/**
 * Workflows (`?settings=workflows`): the host's workflows, edited one at a time on a canvas. Every edit is a draft kept per
 * workflow until Save; a removal can be undone once. Global scope edits the host's workflows; This Project scope edits the
 * overrides the chosen project runs (`projectWorkflows`), and every call then names that project.
 */

type DrawerEntity = NonNullable<ComponentProps<typeof WorkflowDrawer>['entity']>;
type Selection = { readonly id: string; readonly entity: DrawerEntity };
type Policy = WorkflowDefinition['onFailure'];
type Replacement = Pick<RpcInput<'global.workflows.replaceModel'>, 'from' | 'to'>;
/** A workflow as a view lists it: where it is defined, and whether a project's override replaces a global one. */
type Scope = 'project' | 'global';
type ScopedRow = { readonly workflow: Workflow; readonly scope: Scope; readonly overridden: boolean };
/** Every unsaved draft of both scopes, by `${scope}:${projectId}:${slug}`: a slug may be drafted in each at once. */
type Drafts = Readonly<Record<string, WorkflowDefinition>>;
type DraftState = readonly [Drafts, Dispatch<SetStateAction<Drafts>>];

const WORKFLOWS = { name: 'workflows' } as const;
const definitionOf = ({ slug, title, kind, usesWorktree, onFailure, steps }: WorkflowDefinition): WorkflowDefinition =>
  ({ slug, title, kind, usesWorktree, onFailure, steps });

/** Structural equality of plain JSON values, whatever their key order; an `undefined` field counts as absent, as in JSON. */
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = (value: Record<string, unknown>) => Object.keys(value).filter((key) => value[key] !== undefined);
  const leftKeys = keys(left);
  return leftKeys.length === keys(right).length && leftKeys.every((key) => equal(left[key], right[key]));
}
const same = (a: WorkflowDefinition, b: WorkflowDefinition): boolean => equal(definitionOf(a), definitionOf(b));

const isAiStep = (step: WorkflowStep): boolean => step.step_type === 'agent' || step.step_type === 'review' || step.step_type === 'repair';
/** Enabled AI steps with no model: they pause for the owner before running, which never blocks a save. */
const stepsNeedingModel = (workflow: WorkflowDefinition): readonly WorkflowStep[] => workflow.steps.filter((step) => step.enabled && isAiStep(step) && step.models.length === 0);

const stepSelection = (label: Label, step: string): Selection => ({ id: `step:${step}`, entity: { kind: 'step', step, label: label(step) } });

/** What a click on a canvas node opens: its own drawer; a Pick circle opens its step's models. */
function selectionOf(label: Label, entity: CanvasEntity): Selection | null {
  const step = entity.step;
  if (entity.kind === 'trigger') return { id: entity.id, entity: { kind: 'trigger' } };
  if (step === undefined) return null;
  if (entity.kind === 'step' || entity.kind === 'pick') return stepSelection(label, step);
  if (entity.kind === 'model' && entity.slot !== undefined) return { id: entity.id, entity: { kind: 'model', step, slot: entity.slot } };
  return null;
}

/** A step or one of its model slots, removed, with the toast line naming it; null for anything that is never removed. */
function removal(workflow: WorkflowDefinition, label: Label, entity: { readonly kind: string; readonly step?: string | undefined; readonly slot?: number | undefined }) {
  const { step, slot } = entity;
  if (step === undefined) return null;
  if (entity.kind === 'step') return { next: removeWorkflowStep(workflow, step), text: `Removed "${label(step)}"` };
  if (entity.kind !== 'model' || slot === undefined) return null;
  const steps = workflow.steps.map((each) => (each.step_name === step ? { ...each, models: each.models.filter((_, at) => at !== slot) } : each));
  return { next: { ...workflow, steps }, text: `Removed model ${slot + 1} from "${label(step)}"` };
}

/** What an entry's destructive button does: a built-in resets, a custom or project-only workflow is deleted, an override resets from its banner. */
function actionOf(origin: Origin, custom: boolean): Removal | null {
  if (origin === 'global') return custom ? 'delete' : 'reset';
  return origin === 'project' ? 'delete' : null;
}

/** Saved rows plus each workflow's draft; a draft equal to its row is dropped, so dirty means "differs from saved". */
function useDrafts([all, setAll]: DraftState, rows: readonly ScopedRow[], scope: Scope, prefix: string) {
  const stored = useMemo(() => new Map(rows.map((row) => [row.workflow.slug, row])), [rows]);
  const drafts = useMemo(() => Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith(prefix)).map(([, draft]) => [draft.slug, draft])), [all, prefix]);
  useEffect(() => {
    setAll((now) => {
      const kept = Object.entries(now).filter(([key, draft]) => { const row = key.startsWith(prefix) ? stored.get(draft.slug) : undefined; return row === undefined || !same(row.workflow, draft); });
      return kept.length === Object.keys(now).length ? now : Object.fromEntries(kept);
    });
  }, [stored, prefix, setAll]);
  const drop = useCallback((slug: string) => setAll((now) => {
    const key = prefix + slug;
    return key in now ? Object.fromEntries(Object.entries(now).filter(([each]) => each !== key)) : now;
  }), [prefix, setAll]);
  /** A draft back to what is saved (an Undo, a toggle turned back) is no draft: kept, it would hide a later server change. */
  const put = useCallback((workflow: WorkflowDefinition) => {
    const row = stored.get(workflow.slug);
    if (row !== undefined && same(row.workflow, workflow)) drop(workflow.slug);
    else setAll((now) => ({ ...now, [prefix + workflow.slug]: workflow }));
  }, [stored, drop, prefix, setAll]);
  /**
   * Replace model's swap, made in every open draft the server swapped too, so saving one never puts the old model back:
   * the host-wide swap reaches every draft; a project's reaches only its own overrides, never a workflow it inherits.
   */
  const replaceInDrafts = useCallback(({ from, to }: Replacement) => setAll((now) => Object.fromEntries(Object.entries(now).map(([key, draft]) => {
    const reached = scope === 'global' || (key.startsWith(prefix) && stored.get(draft.slug)?.scope !== 'global');
    return [key, reached ? { ...draft, steps: draft.steps.map((step) => ({ ...step, models: replaceSlotModel(step.models, from, to) })) } : draft];
  }))), [prefix, scope, stored, setAll]);
  const entries = useMemo(() => {
    const entry = (workflow: WorkflowDefinition, origin: Origin, custom: boolean, unsaved: boolean, saved: boolean) =>
      ({ workflow, origin, custom, unsaved, saved, action: actionOf(origin, custom), needsModel: stepsNeedingModel(workflow).length > 0 });
    const kept = rows.map((row) => {
      const draft = drafts[row.workflow.slug];
      const origin: Origin = scope === 'global' ? 'global' : row.scope === 'global' ? 'inherited' : row.overridden ? 'override' : 'project';
      return entry(draft ?? definitionOf(row.workflow), origin, !row.workflow.builtIn, draft !== undefined && !same(row.workflow, draft), true);
    });
    const fresh = Object.values(drafts).filter((draft) => !stored.has(draft.slug)).map((workflow) => entry(workflow, scope === 'global' ? 'global' : 'project', true, true, false));
    return [...kept, ...fresh];
  }, [rows, drafts, stored, scope]);
  return { entries, put, drop, replaceInDrafts };
}

/**
 * Calls to the server: whether one is under way, and the last failure. Held by the screen, not one workflow's editor, so
 * a call that ends after a switch still reports. What a call changes comes back through the view.
 */
function useCalls() {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback((call: () => Promise<unknown>, then?: () => void) => {
    setBusy(true);
    setError(null);
    call().then(() => then?.(), (failure: unknown) => setError(messageOf(failure))).finally(() => setBusy(false));
  }, []);
  return { socket, busy, error, run };
}

type Entry = ReturnType<typeof useDrafts>['entries'][number];

const PROJECTS_VIEW = { name: 'projects' } as const;

const scopeOption = (icon: 'globe' | 'folder', text: string) => (
  <span className="inline-flex min-w-0 items-center gap-1.5">
    <Icon name={icon} size={14} className="shrink-0 text-muted-foreground" />
    <span className="truncate">{text}</span>
  </span>
);

function useRetryView(ref: { readonly name: 'projects' } | { readonly name: 'workflows' } | { readonly name: 'projectWorkflows'; readonly projectId: string }) {
  const socket = useTransport();
  return useCallback(() => {
    const id = socket.subscribeView(ref);
    socket.retryView(id);
    socket.unsubscribeView(id);
  }, [socket, ref]);
}

export function Workflows({ projectId }: { readonly projectId: string | null }) {
  const location = useLocation();
  const phone = useMediaQuery(BELOW_MD);
  const [selected, setSelected] = useState(location.params.get('workflowScope') === 'project' ? projectId : null);
  // Consume Manage's launch hint so subsequent dock navigation starts at Global.
  useEffect(() => {
    if (location.settings?.section !== 'workflows' || !location.params.has('workflowScope')) return;
    const params = new URLSearchParams(location.params);
    params.delete('workflowScope');
    navigate(settingsOverlayHref({ ...location, params }, 'workflows'), { replace: true });
  }, [location]);
  const view = useView(PROJECTS_VIEW);
  const retryProjects = useRetryView(PROJECTS_VIEW);
  const projects = useLastReady(view)?.projects;
  const options = useMemo(() => [
    { value: 'global', label: scopeOption('globe', 'Global (all projects)') },
    ...(projects ?? []).map(({ projectId: id, summary }) => ({ value: 'project:' + id, label: scopeOption('folder', summary.title || id) })),
  ], [projects]);
  const scope = selected === null ? 'global' : 'project';
  const value = selected === null ? 'global' : 'project:' + selected;
  const scopeLabel = useMemo(() => (
    selected === null ? 'Global' : (projects?.find((each) => each.projectId === selected)?.summary.title || selected)
  ), [projects, selected]);
  const scopeControl = (
    <Select
      aria-label="Workflow scope"
      size={phone ? 'md' : 'sm'}
      variant="toolbar"
      className="w-full [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate"
      options={options}
      value={value}
      onValueChange={(next) => setSelected(next === 'global' ? null : next.slice('project:'.length))}
    />
  );
  const draftState = useState<Drafts>({});
  const providers = useProviders(useTransport());
  return (
    <ScopedWorkflows
      key={value}
      phone={phone}
      scope={scope}
      scopeLabel={scopeLabel}
      scopeControl={scopeControl}
      projectId={selected}
      draftState={draftState}
      providers={providers}
      projectsError={view.status === 'error' ? view.message : null}
      onRetryProjects={retryProjects}
    />
  );
}

interface ScopedWorkflowsProps {
  readonly phone: boolean;
  readonly providers: ReturnType<typeof useProviders>;
  readonly scope: Scope;
  readonly scopeLabel: string;
  readonly scopeControl: ReactNode;
  readonly projectId: string | null;
  readonly draftState: DraftState;
  readonly projectsError: string | null;
  readonly onRetryProjects: () => void;
}

const resolveViewError = (view: { readonly status: string; readonly message?: string }, projectsError: string | null, retryView: () => void, onRetryProjects: () => void) =>
  (view.status === 'error'
    ? { message: view.message ?? null, retry: retryView }
    : { message: projectsError, retry: projectsError !== null ? onRetryProjects : undefined });

function ScopedWorkflows({ phone, scope, scopeLabel, scopeControl, projectId, draftState, providers, projectsError, onRetryProjects }: ScopedWorkflowsProps) {
  const target = scope === 'project' && projectId !== null ? projectId : undefined;
  const viewRef = useMemo(() => (target === undefined ? WORKFLOWS : { name: 'projectWorkflows', projectId: target } as const), [target]);
  const view = useView(viewRef);
  const retryView = useRetryView(viewRef);
  const rows = useLastReady(view)?.workflows ?? null;
  const listed = useMemo<readonly ScopedRow[]>(() => (rows ?? []).filter((row) => target !== undefined || row.scope === 'global'), [rows, target]);
  // What Replace model counts and swaps: the host's workflows, or in a project only the overrides it defines.
  const replaceable = useMemo(() => listed.filter((row) => row.scope === scope).map((row) => row.workflow), [listed, scope]);
  const drafts = useDrafts(draftState, listed, scope, `${scope}:${encodeURIComponent(projectId ?? '')}:`);
  const calls = useCalls();
  const [slug, setSlug] = useState<string | null>(null);
  const chosen = drafts.entries.find((entry) => entry.workflow.slug === slug);
  // The workflow chosen is gone (deleted here or by Lead, or a new draft discarded): the choice goes with it, so the
  // canvas never jumps back if a workflow of that slug comes again.
  useEffect(() => {
    if (slug !== null && rows !== null && chosen === undefined) setSlug(null);
  }, [slug, rows, chosen]);
  const current = chosen ?? drafts.entries[0];
  if (view.status === 'error' && rows === null) {
    return <WorkflowReadError phone={phone} scopeControl={scopeControl} message={view.message} onRetry={retryView} />;
  }
  if (rows === null) return <WorkflowLoading phone={phone} scopeControl={scopeControl} />;
  if (current === undefined) {
    return <NoWorkflows phone={phone} scopeControl={scopeControl} onCreate={(created) => (drafts.put(created), setSlug(created.slug))} />;
  }
  const { message: viewError, retry: onRetryError } = resolveViewError(view, projectsError, retryView, onRetryProjects);
  // Keyed by workflow: switching one drops the other's selection, Undo, open dialog and panel with it.
  return (
    <WorkflowEditor
      key={current.workflow.slug} {...drafts} {...calls} current={current} saved={replaceable} providers={providers} onSwitch={setSlug}
      scope={scope} scopeLabel={scopeLabel} scopeControl={scopeControl} projectId={target} viewError={viewError} onRetryError={onRetryError}
    />
  );
}

/** Layout-stable shimmer matching the desktop rail + 40px strip + canvas, or phone picker + vertical step cards. */
function WorkflowLoading({ phone, scopeControl }: { readonly phone: boolean; readonly scopeControl: ReactNode }) {
  if (phone) {
    return (
      <div role="status" aria-label="Loading workflows" aria-busy="true" className="flex min-h-0 flex-1 flex-col gap-2.5 p-4">
        <Skeleton className="h-9 w-full rounded-full" />
        <Skeleton className="h-15 w-full rounded-lg" />
        <Skeleton className="h-15 w-full rounded-lg" />
        <Skeleton className="h-15 w-full rounded-lg" />
      </div>
    );
  }
  return (
    <div role="status" aria-label="Loading workflows" aria-busy="true" className="flex min-h-0 flex-1">
      <WorkflowRailShell scopeControl={scopeControl}>
        <div className="flex flex-col gap-2 p-2">
          <Skeleton className="mt-1 h-3 w-1/2" />
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-5/6" />
          <Skeleton className="h-6 w-4/5" />
          <div className="my-1.5 h-px bg-hairline" />
          <Skeleton className="h-3 w-2/5" />
          <Skeleton className="h-10 w-full rounded-md" />
          <Skeleton className="h-10 w-full rounded-md" />
        </div>
      </WorkflowRailShell>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex h-10 shrink-0 items-center border-b border-hairline px-4">
          <Skeleton className="h-7 w-48 rounded-full" />
        </div>
        <div className="flex flex-1 items-start gap-4 p-6">
          <Skeleton className="size-14 rounded-lg" />
          <Skeleton className="h-15 w-36 rounded-lg" />
          <Skeleton className="h-15 w-36 rounded-lg" />
        </div>
      </div>
    </div>
  );
}

/** Read error before any rows arrived: keeps Scope reachable so the owner can switch scope or Retry. */
function WorkflowReadError({ phone, scopeControl, message, onRetry }: { readonly phone: boolean; readonly scopeControl: ReactNode; readonly message: string; readonly onRetry: () => void }) {
  return (
    <>
      <SettingsModalChrome />
      <CanvasPage
        rail={phone ? undefined : <WorkflowRailShell scopeControl={scopeControl}><p className="caption px-2 pt-2 text-muted-foreground">Couldn’t load this scope.</p></WorkflowRailShell>}
        toolbar={phone ? <div className="flex h-11 shrink-0 items-center border-b border-hairline px-4">{scopeControl}</div> : undefined}
      >
        <div className="flex h-full flex-col">
          <EmptyState tone="error" icon="triangle-alert" title="Couldn’t load workflows" description={message} action={<Button icon="rotate-cw" onClick={onRetry}>Retry</Button>} />
        </div>
      </CanvasPage>
    </>
  );
}

/** No workflow to edit: keeps Scope reachable and offers New, which the empty state points at. */
function NoWorkflows({ phone, scopeControl, onCreate }: { readonly phone: boolean; readonly scopeControl: ReactNode; readonly onCreate: (workflow: WorkflowDefinition) => void }) {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <SettingsModalChrome header={<NewButton phone={phone} onNew={() => setCreating(true)} />} />
      <CanvasPage
        rail={phone ? undefined : <WorkflowRailShell scopeControl={scopeControl}><p className="caption px-2 pt-2 text-muted-foreground">No workflows in this scope.</p></WorkflowRailShell>}
        toolbar={phone ? <div className="flex h-11 shrink-0 items-center border-b border-hairline px-4">{scopeControl}</div> : undefined}
      >
        <div className="flex h-full flex-col">
          <EmptyState icon="workflow" title="No workflows yet" description="Create one with New, or ask Lead to." />
        </div>
      </CanvasPage>
      <NewWorkflowDialog open={creating} onOpenChange={setCreating} workflows={[]} onCreate={onCreate} />
    </>
  );
}

type Calls = ReturnType<typeof useCalls>;

interface WorkflowEditorProps extends Calls {
  readonly entries: readonly Entry[];
  readonly current: Entry;
  /** The saved workflows Replace model changes in this scope. */
  readonly saved: readonly WorkflowDefinition[];
  readonly scope: Scope;
  readonly scopeLabel: string;
  readonly scopeControl: ReactNode;
  /** The project the calls name; undefined in Global scope, where none does. */
  readonly projectId: string | undefined;
  readonly viewError: string | null;
  readonly onRetryError: (() => void) | undefined;
  /** Read once for the screen, so switching workflows or scope keeps the subscriptions view. */
  readonly providers: ReturnType<typeof useProviders>;
  readonly put: (workflow: WorkflowDefinition) => void;
  readonly drop: (slug: string) => void;
  readonly replaceInDrafts: (replacement: Replacement) => void;
  readonly onSwitch: (slug: string) => void;
}

/** One workflow being edited: its header, canvas strip, notices, canvas, drawer and dialogs. */
function WorkflowEditor(props: WorkflowEditorProps) {
  const { entries, current, saved, scope, scopeLabel, scopeControl, projectId, viewError, onRetryError, providers: { providers, onOpenChange: askProviders }, put, drop, replaceInDrafts, onSwitch, socket, busy, error, run } = props;
  const phone = useMediaQuery(BELOW_MD);
  const [selection, setSelection] = useState<Selection | null>(null);
  /** The last removal, numbered so a newer one restarts its toast's wait. */
  const [undo, setUndo] = useState<{ readonly workflow: WorkflowDefinition; readonly text: string; readonly seq: number } | null>(null);
  const expireUndo = useCallback(() => setUndo(null), []);
  const [dialog, setDialog] = useState<'replace' | 'new' | 'confirm' | null>(null);
  /** The phone's two bottom sheets: the workflows to switch to, and the steps to add. */
  const [sheet, setSheet] = useState<'workflows' | 'steps' | null>(null);
  const workflow = current.workflow;

  const select = (next: Selection | null) => {
    if (next !== null) askProviders(true);
    setSelection(next);
  };
  const remove = (entity: Parameters<typeof removal>[2]) => {
    const removed = removal(workflow, stepTitle, entity);
    if (removed === null) return;
    put(removed.next);
    setUndo((was) => ({ workflow, text: removed.text, seq: (was?.seq ?? 0) + 1 }));
    setSelection(null);
  };
  const move = (step: string, direction: 'earlier' | 'later') => {
    const next = moveWorkflowStep(workflow, step, direction);
    if (next === workflow) return;
    put(next);
    setUndo((was) => ({ workflow, text: `Moved "${stepTitle(step)}" ${direction}`, seq: (was?.seq ?? 0) + 1 }));
  };
  // On the canvas, or inside the open drawer, whose modal sheet would otherwise cover it.
  const undoToast = (className = '') => undo !== null && (
    <UndoToast key={undo.seq} text={undo.text} onUndo={() => (put(undo.workflow), setUndo(null))} onExpire={expireUndo} className={className} />
  );
  const fix = (each: Fix) => ('edit' in each ? put(applyWorkflowEdit(workflow, each.edit)) : select(stepSelection(stepTitle, each.openStep)));
  const problems = formatWorkflowProblems(workflow, workflowProblemDetails(workflow));
  const change = (input: RpcInput<'global.workflows.change'>, then?: () => void) => run(() => socket.call('global.workflows.change', input), then);
  // Every call names the project in This Project scope, and never in Global.
  const target = projectId === undefined ? {} : { projectId };
  const resetOrRemove = (op: 'remove' | 'reset') => change({ op, slug: workflow.slug, ...target }, () => drop(workflow.slug));
  const confirm = () => {
    setDialog(null);
    if (!current.saved) return drop(workflow.slug);
    resetOrRemove(current.action === 'delete' ? 'remove' : 'reset');
  };
  const closeDialog = (open: boolean) => !open && setDialog(null);
  const add = (id: Parameters<typeof insertWorkflowStep>[1]) => put(insertWorkflowStep(workflow, id));
  const onReplace = () => (askProviders(true), setDialog('replace'));
  const toolbar = {
    workflow, busy, removal: current.action, onRemoval: () => setDialog('confirm'),
    onPolicy: (onFailure: Policy) => put({ ...workflow, onFailure }),
  };

  const toastError = error ?? viewError;
  const toastRetry = error === null ? onRetryError : undefined;

  return (
    <>
      <EditorHeader
        phone={phone} unsaved={current.unsaved} canSave={!busy && current.unsaved && problems.length === 0}
        onReplace={onReplace}
        onSave={() => change({ op: 'save', ...target, workflow: definitionOf(workflow) })} onNew={() => setDialog('new')}
      />
      <CanvasPage
        rail={phone ? undefined : <WorkflowRail scopeControl={scopeControl} entries={entries} current={current} onSwitch={onSwitch} onAdd={add} projectScoped={scope === 'project'} />}
        toolbar={
          <>
            <EditorToolbar
              phone={phone} toolbar={toolbar} current={current} scopeLabel={scopeLabel}
              onReplace={onReplace} onPick={() => setSheet('workflows')} onAddStep={() => setSheet('steps')} onResetOverride={() => resetOrRemove('reset')}
            />
            <ProblemBanner notices={problems} onFix={fix} />
            <ModelBanner steps={stepsNeedingModel(workflow)} label={stepTitle} onPick={(step) => select(stepSelection(stepTitle, step))} />
          </>
        }
      >
        {/* absolute, so the canvas has a definite size whatever the notices above take */}
        <div className="absolute inset-0">
          <WorkflowCanvas
            workflow={workflow} selectedId={selection === null ? null : selection.id}
            onSelect={(entity) => select(selectionOf(stepTitle, entity))} onRemove={remove}
            onToggleStep={(step, enabled) => put({ ...workflow, steps: workflow.steps.map((each) => (each.step_name === step ? { ...each, enabled } : each)) })}
            onInsert={(id, at) => put(insertWorkflowStep(workflow, id, at))} providers={providers}
          />
        </div>
        <CallError message={toastError} onRetry={toastRetry} className="absolute bottom-3 left-3 z-20 max-md:bottom-14" />
        {selection === null && undoToast('absolute inset-x-3 bottom-3 z-10 mx-auto w-fit')}
      </CanvasPage>
      {phone && (
        <PhoneSheets
          scopeControl={scopeControl} entries={entries} current={current} onSwitch={onSwitch} onAdd={add} projectScoped={scope === 'project'}
          open={sheet} onOpenChange={(open) => !open && setSheet(null)}
        />
      )}
      <WorkflowDrawer
        workflow={workflow} entity={selection === null ? null : selection.entity} providers={providers}
        onChange={put} onRemove={remove} onMove={move} onRenamed={(step) => setSelection(stepSelection(stepTitle, step))} onClose={() => setSelection(null)}
        undo={undoToast()}
      />
      <ReplaceModelDialog
        open={dialog === 'replace'} onOpenChange={closeDialog} workflows={saved} providers={providers} busy={busy} projectScoped={scope === 'project'}
        onReplace={(replacement) => run(() => socket.call('global.workflows.replaceModel', { ...replacement, ...target }), () => (replaceInDrafts(replacement), setDialog(null)))}
      />
      <NewWorkflowDialog
        open={dialog === 'new'} onOpenChange={closeDialog} workflows={entries.map((entry) => entry.workflow)}
        onCreate={(created) => (put(created), onSwitch(created.slug))}
      />
      {current.action !== null && (
        <ConfirmWorkflowDialog open={dialog === 'confirm'} onOpenChange={closeDialog} action={current.action} workflowTitle={workflow.title} onConfirm={confirm} />
      )}
    </>
  );
}

interface EditorToolbarProps {
  readonly phone: boolean;
  readonly toolbar: {
    readonly workflow: WorkflowDefinition;
    readonly busy: boolean;
    readonly removal: Removal | null;
    readonly onRemoval: () => void;
    readonly onPolicy: (onFailure: Policy) => void;
  };
  readonly current: Entry;
  readonly scopeLabel: string;
  readonly onReplace: () => void;
  readonly onPick: () => void;
  readonly onAddStep: () => void;
  readonly onResetOverride: () => void;
}

function EditorToolbar({ phone, toolbar, current, scopeLabel, onReplace, onPick, onAddStep, onResetOverride }: EditorToolbarProps) {
  if (!phone) return <DesktopToolbar {...toolbar} origin={current.origin} custom={current.custom} onResetOverride={onResetOverride} />;
  return (
    <>
      <PhoneToolbar {...toolbar} origin={current.origin} scopeLabel={scopeLabel} unsaved={current.unsaved} onReplace={onReplace} onPick={onPick} onAddStep={onAddStep} />
      <ScopeBanner origin={current.origin} busy={toolbar.busy} onReset={onResetOverride} />
    </>
  );
}

interface EditorHeaderProps {
  readonly phone: boolean;
  readonly unsaved: boolean;
  readonly canSave: boolean;
  readonly onReplace: () => void;
  readonly onSave: () => void;
  readonly onNew: () => void;
}

/** New, in the modal's header: an icon on a phone. */
const NewButton = ({ phone, onNew }: { readonly phone: boolean; readonly onNew: () => void }) =>
  (phone ? <IconButton icon="plus" label="New workflow" size="md" onClick={onNew} /> : <Button icon="plus" size="sm" onClick={onNew}>New</Button>);

/** The modal header's part: Unsaved status, desktop Replace model, + New, and Save. */
function EditorHeader({ phone, unsaved, canSave, onReplace, onSave, onNew }: EditorHeaderProps) {
  return (
    <SettingsModalChrome
      header={
        <>
          {unsaved && <span className="small flex items-center gap-1.5 whitespace-nowrap text-muted-foreground"><StatusDot tone="primary" /><span className="max-md:sr-only">Unsaved</span></span>}
          {!phone && <Button variant="ghost" size="sm" icon="arrow-right-left" onClick={onReplace}>Replace model</Button>}
          <ButtonGroup className="gap-1 md:gap-2">
            {phone ? (
              <>
                <Button variant="primary" size="md" disabled={!canSave} onClick={onSave}>Save</Button>
                <NewButton phone onNew={onNew} />
              </>
            ) : (
              <>
                <NewButton phone={false} onNew={onNew} />
                <Button variant="primary" size="sm" disabled={!canSave} onClick={onSave}>Save</Button>
              </>
            )}
          </ButtonGroup>
        </>
      }
    />
  );
}

interface PhoneSheetsProps {
  readonly scopeControl: ReactNode;
  readonly entries: readonly Entry[];
  readonly current: Entry;
  readonly onSwitch: (slug: string) => void;
  readonly onAdd: (id: Parameters<typeof insertWorkflowStep>[1]) => void;
  readonly projectScoped: boolean;
  /** Which sheet is open. */
  readonly open: 'workflows' | 'steps' | null;
  readonly onOpenChange: (open: boolean) => void;
}

/** What the phone has in place of the rail: the scope + workflows to switch to, and the steps to add. */
function PhoneSheets({ scopeControl, entries, current, onSwitch, onAdd, projectScoped, open, onOpenChange }: PhoneSheetsProps) {
  return (
    <>
      <WorkflowPickerSheet scopeControl={scopeControl} entries={entries} current={current} onSwitch={onSwitch} open={open === 'workflows'} onOpenChange={onOpenChange} />
      <AddStepSheet workflow={current.workflow} onAdd={onAdd} projectScoped={projectScoped} open={open === 'steps'} onOpenChange={onOpenChange} />
    </>
  );
}
