import { replaceSlotModel, workflowProblems, type RpcInput, type Workflow, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState, type ComponentProps, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useProviders } from '../components/lead-chat-state';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot } from '../components/relay/Status';
import { CanvasPage } from '../components/relay/Templates';
import { WorkflowCanvas } from '../components/workflow-canvas/WorkflowCanvas';
import { ConfirmWorkflowDialog, NewWorkflowDialog, ReplaceModelDialog } from '../components/workflow-canvas/WorkflowDialogs';
import { WorkflowDrawer } from '../components/workflow-canvas/WorkflowDrawer';
import { CallError, ModelBanner, ProblemBanner, ScopeBanner, type Fix, type Label, type Origin } from '../components/workflow-canvas/WorkflowNotices';
import type { CanvasEntity } from '../components/workflow-canvas/WorkflowNodes';
import { AddStepSheet, WorkflowPickerSheet, WorkflowRail } from '../components/workflow-canvas/WorkflowPalette';
import { DesktopToolbar, PhoneToolbar, type Removal, type Scope } from '../components/workflow-canvas/WorkflowToolbar';
import {
  applyWorkflowEdit, formatWorkflowProblems, insertWorkflowStep, layoutWorkflow, moveWorkflowStep, removeWorkflowStep, stepTitle,
} from '../components/workflow-canvas/workflow-model';
import { useSettingsHeaderTitle } from '../layouts/SettingsShell';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { UndoToast } from '../ui/undo-toast';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

/**
 * Workflows (`#/workflows`): the host's workflows, edited one at a time on a canvas. Every edit is a draft kept per
 * workflow until Save; a removal can be undone once. Global scope edits the host's workflows; This Project scope edits the
 * overrides the chosen project runs (`projectWorkflows`), and every call then names that project.
 */

type DrawerEntity = NonNullable<ComponentProps<typeof WorkflowDrawer>['entity']>;
type Selection = { readonly id: string; readonly entity: DrawerEntity };
type Policy = WorkflowDefinition['onFailure'];
type Replacement = Pick<RpcInput<'global.workflows.replaceModel'>, 'from' | 'to'>;
/** A workflow as a view lists it: where it is defined, and whether a project's override replaces a global one. */
type ScopedRow = { readonly workflow: Workflow; readonly scope: Scope; readonly overridden: boolean };
/** Every unsaved draft of both scopes, by `${scope}:${slug}`: a slug may be drafted in each at once. */
type Drafts = Readonly<Record<string, WorkflowDefinition>>;
type DraftState = readonly [Drafts, Dispatch<SetStateAction<Drafts>>];

const WORKFLOWS = { name: 'workflows' } as const;
const draftKey = (scope: Scope, slug: string): string => `${scope}:${slug}`;
const TAGS: Readonly<Record<Origin, string | null>> = { global: null, inherited: 'Global', override: 'Override', project: 'Project only' };

/** Only the fields a save carries: what a draft and its saved row are compared on. */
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

/** Every step's title from one layout pass, read once per workflow change rather than once per step. */
function useStepLabels(workflow: WorkflowDefinition): Label {
  return useMemo(() => {
    const labels = new Map(layoutWorkflow(workflow).nodes.flatMap((node) => (node.kind === 'step' && node.step !== undefined ? [[node.step, node.label ?? node.step] as const] : [])));
    return (step: string) => labels.get(step) ?? step;
  }, [workflow]);
}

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
function useDrafts([all, setAll]: DraftState, rows: readonly ScopedRow[], scope: Scope) {
  const stored = useMemo(() => new Map(rows.map((row) => [row.workflow.slug, row])), [rows]);
  const prefix = draftKey(scope, '');
  const drafts = useMemo(() => Object.fromEntries(Object.entries(all).filter(([key]) => key.startsWith(prefix)).map(([, draft]) => [draft.slug, draft])), [all, prefix]);
  useEffect(() => {
    setAll((now) => {
      const kept = Object.entries(now).filter(([key, draft]) => { const row = key.startsWith(prefix) ? stored.get(draft.slug) : undefined; return row === undefined || !same(row.workflow, draft); });
      return kept.length === Object.keys(now).length ? now : Object.fromEntries(kept);
    });
  }, [stored, prefix, setAll]);
  const drop = useCallback((slug: string) => setAll((now) => {
    const key = draftKey(scope, slug);
    return key in now ? Object.fromEntries(Object.entries(now).filter(([each]) => each !== key)) : now;
  }), [scope, setAll]);
  /** A draft back to what is saved (an Undo, a toggle turned back) is no draft: kept, it would hide a later server change. */
  const put = useCallback((workflow: WorkflowDefinition) => {
    const row = stored.get(workflow.slug);
    if (row !== undefined && same(row.workflow, workflow)) drop(workflow.slug);
    else setAll((now) => ({ ...now, [draftKey(scope, workflow.slug)]: workflow }));
  }, [stored, drop, scope, setAll]);
  /**
   * Replace model's swap, made in every open draft the server swapped too, so saving one never puts the old model back:
   * the host-wide swap reaches every draft; a project's reaches only its own overrides, never a workflow it inherits.
   */
  const replaceInDrafts = useCallback(({ from, to }: Replacement) => setAll((now) => Object.fromEntries(Object.entries(now).map(([key, draft]) => {
    const reached = scope === 'global' || (key.startsWith(draftKey('project', '')) && stored.get(draft.slug)?.scope !== 'global');
    return [key, reached ? { ...draft, steps: draft.steps.map((step) => ({ ...step, models: replaceSlotModel(step.models, from, to) })) } : draft];
  }))), [scope, stored, setAll]);
  const entries = useMemo(() => {
    const entry = (workflow: WorkflowDefinition, origin: Origin, custom: boolean, unsaved: boolean, saved: boolean) =>
      ({ workflow, origin, custom, unsaved, saved, tag: origin === 'global' ? (custom ? 'Custom' : null) : TAGS[origin], action: actionOf(origin, custom), needsModel: stepsNeedingModel(workflow).length > 0 });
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

export function Workflows({ projectId }: { readonly projectId: string | null }) {
  const [scope, setScope] = useState<Scope>('global');
  const draftState = useState<Drafts>({});
  const providers = useProviders(useTransport());
  // The phone's section picker, or the plain name: held here so the header stays put while a scope's rows load.
  const title = useSettingsHeaderTitle('Workflows');
  // Keyed by scope: the other scope's view, chosen workflow and editor never show through while its rows load.
  return <ScopedWorkflows key={scope} scope={scope} projectId={projectId} onScope={setScope} draftState={draftState} providers={providers} title={title} />;
}

interface ScopedWorkflowsProps {
  readonly providers: ReturnType<typeof useProviders>;
  readonly scope: Scope;
  readonly projectId: string | null;
  readonly onScope: (scope: Scope) => void;
  readonly draftState: DraftState;
  readonly title: ReactNode;
}

function ScopedWorkflows({ scope, projectId, onScope, draftState, providers, title }: ScopedWorkflowsProps) {
  const target = scope === 'project' && projectId !== null ? projectId : undefined;
  const view = useView(useMemo(() => (target === undefined ? WORKFLOWS : { name: 'projectWorkflows', projectId: target } as const), [target]));
  const rows = useLastReady(view)?.workflows ?? null;
  const listed = useMemo<readonly ScopedRow[]>(() => (rows ?? []).filter((row) => target !== undefined || row.scope === 'global'), [rows, target]);
  // What Replace model counts and swaps: the host's workflows, or in a project only the overrides it defines.
  const replaceable = useMemo(() => listed.filter((row) => row.scope === scope).map((row) => row.workflow), [listed, scope]);
  const drafts = useDrafts(draftState, listed, scope);
  const calls = useCalls();
  const [slug, setSlug] = useState<string | null>(null);
  const chosen = drafts.entries.find((entry) => entry.workflow.slug === slug);
  // The workflow chosen is gone (deleted here or by Lead, or a new draft discarded): the choice goes with it, so the
  // canvas never jumps back if a workflow of that slug comes again.
  useEffect(() => {
    if (slug !== null && rows !== null && chosen === undefined) setSlug(null);
  }, [slug, rows, chosen]);
  const current = chosen ?? drafts.entries[0];
  if (rows === null) return <><PageHeader title={title} /><EmptyState icon="workflow" title="Loading workflows…" description="The workflows show here once they have been read." /></>;
  if (current === undefined) return <NoWorkflows title={title} onCreate={(created) => (drafts.put(created), setSlug(created.slug))} />;
  // Keyed by workflow: switching one drops the other's selection, Undo, open dialog and panel with it.
  return (
    <WorkflowEditor
      key={current.workflow.slug} {...drafts} {...calls} current={current} saved={replaceable} providers={providers} onSwitch={setSlug}
      scope={scope} projectId={target} canScope={projectId !== null} onScope={onScope} title={title}
    />
  );
}

/** No workflow to edit: the header still offers New, which the empty state points at. */
function NoWorkflows({ title, onCreate }: { readonly title: ReactNode; readonly onCreate: (workflow: WorkflowDefinition) => void }) {
  const phone = useMediaQuery(BELOW_MD);
  const [creating, setCreating] = useState(false);
  return (
    <>
      <PageHeader title={title} actions={<NewButton phone={phone} onNew={() => setCreating(true)} />} />
      <EmptyState icon="workflow" title="No workflows yet" description="Create one with New, or ask Lead to." />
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
  /** The project the calls name; undefined in Global scope, where none does. */
  readonly projectId: string | undefined;
  /** A project is chosen, so This Project is on offer. */
  readonly canScope: boolean;
  readonly onScope: (scope: Scope) => void;
  /** Read once for the screen, so switching workflows or scope keeps the subscriptions view. */
  readonly providers: ReturnType<typeof useProviders>;
  readonly put: (workflow: WorkflowDefinition) => void;
  readonly drop: (slug: string) => void;
  readonly replaceInDrafts: (replacement: Replacement) => void;
  readonly onSwitch: (slug: string) => void;
  readonly title: ReactNode;
}

/** One workflow being edited: its header, toolbar, notices, canvas, drawer and dialogs. */
function WorkflowEditor(props: WorkflowEditorProps) {
  const { entries, current, saved, scope, projectId, canScope, onScope, providers: { providers, onOpenChange: askProviders }, put, drop, replaceInDrafts, onSwitch, socket, busy, error, run, title } = props;
  const phone = useMediaQuery(BELOW_MD);
  const [selection, setSelection] = useState<Selection | null>(null);
  /** The last removal, numbered so a newer one restarts its toast's wait. */
  const [undo, setUndo] = useState<{ readonly workflow: WorkflowDefinition; readonly text: string; readonly seq: number } | null>(null);
  const expireUndo = useCallback(() => setUndo(null), []);
  const [dialog, setDialog] = useState<'replace' | 'new' | 'confirm' | null>(null);
  /** The phone's two bottom sheets: the workflows to switch to, and the steps to add. */
  const [sheet, setSheet] = useState<'workflows' | 'steps' | null>(null);
  const workflow = current.workflow;
  const label = useStepLabels(workflow);

  const select = (next: Selection | null) => {
    if (next !== null) askProviders(true);
    setSelection(next);
  };
  const remove = (entity: Parameters<typeof removal>[2]) => {
    const removed = removal(workflow, label, entity);
    if (removed === null) return;
    put(removed.next);
    setUndo((was) => ({ workflow, text: removed.text, seq: (was?.seq ?? 0) + 1 }));
    setSelection(null);
  };
  const move = (step: string, direction: 'earlier' | 'later') => {
    const next = moveWorkflowStep(workflow, step, direction);
    if (next === workflow) return;
    put(next);
    setUndo((was) => ({ workflow, text: `Moved "${label(step)}" ${direction}`, seq: (was?.seq ?? 0) + 1 }));
  };
  // On the canvas, or inside the open drawer, whose modal sheet would otherwise cover it.
  const undoToast = (className = '') => undo !== null && (
    <UndoToast key={undo.seq} text={undo.text} onUndo={() => (put(undo.workflow), setUndo(null))} onExpire={expireUndo} className={className} />
  );
  const fix = (each: Fix) => ('edit' in each ? put(applyWorkflowEdit(workflow, each.edit)) : select(stepSelection(label, each.openStep)));
  const problems = formatWorkflowProblems(workflow, workflowProblems(workflow));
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
  const toolbar = {
    workflow, scope: canScope ? scope : null, onScope, busy, removal: current.action, onRemoval: () => setDialog('confirm'),
    onPolicy: (onFailure: Policy) => put({ ...workflow, onFailure }),
    onReplace: () => (askProviders(true), setDialog('replace')),
  };

  return (
    <>
      <EditorHeader
        title={title} phone={phone} unsaved={current.unsaved} canSave={!busy && current.unsaved && problems.length === 0}
        onSave={() => change({ op: 'save', ...target, workflow: definitionOf(workflow) })} onNew={() => setDialog('new')}
      />
      <CanvasPage
        rail={phone ? undefined : <WorkflowRail entries={entries} current={current} onSwitch={onSwitch} onAdd={add} projectScoped={scope === 'project'} />}
        toolbar={
          <>
            {phone ? <PhoneToolbar {...toolbar} onPick={() => setSheet('workflows')} onAddStep={() => setSheet('steps')} /> : <DesktopToolbar {...toolbar} />}
            <CallError message={error} />
            <ScopeBanner origin={current.origin} busy={busy} onReset={() => resetOrRemove('reset')} />
            <ProblemBanner notices={problems} onFix={fix} />
            <ModelBanner steps={stepsNeedingModel(workflow)} label={label} onPick={(step) => select(stepSelection(label, step))} />
          </>
        }
      >
        {/* absolute, so the canvas has a definite size whatever the notices above take */}
        <div className="absolute inset-0">
          <WorkflowCanvas
            workflow={workflow} selectedId={selection === null ? null : selection.id}
            onSelect={(entity) => select(selectionOf(label, entity))} onRemove={remove}
            onToggleStep={(step, enabled) => put({ ...workflow, steps: workflow.steps.map((each) => (each.step_name === step ? { ...each, enabled } : each)) })}
            onInsert={(id, at) => put(insertWorkflowStep(workflow, id, at))} providers={providers}
          />
        </div>
        {selection === null && undoToast('absolute inset-x-3 bottom-3 z-10 mx-auto w-fit')}
      </CanvasPage>
      {phone && (
        <PhoneSheets
          entries={entries} current={current} onSwitch={onSwitch} onAdd={add} projectScoped={scope === 'project'}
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

interface EditorHeaderProps {
  readonly title: ReactNode;
  readonly phone: boolean;
  readonly unsaved: boolean;
  readonly canSave: boolean;
  readonly onSave: () => void;
  readonly onNew: () => void;
}

/** New, in the top bar: an icon on a phone. */
const NewButton = ({ phone, onNew }: { readonly phone: boolean; readonly onNew: () => void }) =>
  (phone ? <IconButton icon="plus" label="New workflow" size="touch" onClick={onNew} /> : <Button icon="plus" onClick={onNew}>New</Button>);

/** The top bar's part: the title, the Unsaved meta, and Save and New (New is an icon on a phone). */
function EditorHeader({ title, phone, unsaved, canSave, onSave, onNew }: EditorHeaderProps) {
  return (
    <PageHeader
      title={title}
      meta={unsaved && <><StatusDot tone="needs_user" /><span className="max-md:sr-only">Unsaved</span></>}
      actions={
        <ButtonGroup className="gap-1 md:gap-2">
          <Button variant="primary" size={phone ? 'touch' : 'md'} disabled={!canSave} onClick={onSave}>Save</Button>
          <NewButton phone={phone} onNew={onNew} />
        </ButtonGroup>
      }
    />
  );
}

interface PhoneSheetsProps {
  readonly entries: readonly Entry[];
  readonly current: Entry;
  readonly onSwitch: (slug: string) => void;
  readonly onAdd: (id: Parameters<typeof insertWorkflowStep>[1]) => void;
  readonly projectScoped: boolean;
  /** Which sheet is open. */
  readonly open: 'workflows' | 'steps' | null;
  readonly onOpenChange: (open: boolean) => void;
}

/** What the phone has in place of the rail: the workflows to switch to, and the steps to add. */
function PhoneSheets({ entries, current, onSwitch, onAdd, projectScoped, open, onOpenChange }: PhoneSheetsProps) {
  return (
    <>
      <WorkflowPickerSheet entries={entries} current={current} onSwitch={onSwitch} open={open === 'workflows'} onOpenChange={onOpenChange} />
      <AddStepSheet workflow={current.workflow} onAdd={onAdd} projectScoped={projectScoped} open={open === 'steps'} onOpenChange={onOpenChange} />
    </>
  );
}
