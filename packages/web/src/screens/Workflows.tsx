import { replaceSlotModel, workflowProblems, type RpcInput, type Workflow, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import { AlertTriangle, PanelLeft, Plus, Replace } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ComponentProps, type Dispatch, type SetStateAction } from 'react';
import { useProviders } from '../components/lead-chat-state';
import { WorkflowCanvas } from '../components/workflow-canvas/WorkflowCanvas';
import { ConfirmWorkflowDialog, NewWorkflowDialog, ReplaceModelDialog } from '../components/workflow-canvas/WorkflowDialogs';
import { agentRoles, WorkflowDrawer } from '../components/workflow-canvas/WorkflowDrawer';
import type { CanvasEntity } from '../components/workflow-canvas/WorkflowNodes';
import { KindBadge, WorkflowPalette } from '../components/workflow-canvas/WorkflowPalette';
import {
  applyWorkflowEdit, formatWorkflowProblems, insertWorkflowStep, layoutWorkflow, removeWorkflowStep,
} from '../components/workflow-canvas/workflow-model';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { StatusBadge } from '../ui/status-badge';
import { StatusDot } from '../ui/status-dot';
import { UndoToast } from '../ui/undo-toast';

/**
 * Workflows (`#/workflows`): the host's workflows, edited one at a time on a canvas. Every edit is a draft kept per
 * workflow until Save; a removal can be undone once. Global scope edits the host's workflows; This Project scope edits the
 * overrides the chosen project runs (`projectWorkflows`), and every call then names that project.
 */

type DrawerEntity = NonNullable<ComponentProps<typeof WorkflowDrawer>['entity']>;
type Selection = { readonly id: string; readonly entity: DrawerEntity };
type Notice = ReturnType<typeof formatWorkflowProblems>[number];
type Fix = Notice['fixes'][number];
type Policy = WorkflowDefinition['onFailure'];
type Replacement = Pick<RpcInput<'global.workflows.replaceModel'>, 'from' | 'to'>;
type Scope = 'global' | 'project';
/** A workflow as a view lists it: where it is defined, and whether a project's override replaces a global one. */
type ScopedRow = { readonly workflow: Workflow; readonly scope: Scope; readonly overridden: boolean };
/** Where an entry comes from in the scope on screen: the host's own, one a project inherits, its override of one, or its own. */
type Origin = 'global' | 'inherited' | 'override' | 'project';
/** Every unsaved draft of both scopes, by `${scope}:${slug}`: a slug may be drafted in each at once. */
type Drafts = Readonly<Record<string, WorkflowDefinition>>;
type DraftState = readonly [Drafts, Dispatch<SetStateAction<Drafts>>];

const WORKFLOWS = { name: 'workflows' } as const;
const SCOPE_OPTIONS = [{ value: 'global', label: 'Global' }, { value: 'project', label: 'This Project' }] as const;
const draftKey = (scope: Scope, slug: string): string => `${scope}:${slug}`;
const TAGS: Readonly<Record<Origin, string | null>> = { global: null, inherited: 'Global', override: 'Override', project: 'Project only' };
const AGENTS = { name: 'agents' } as const;
const NO_AGENTS: readonly never[] = [];
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

/** A step's title as the canvas draws it. */
type Label = (step: string) => string;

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
  if (entity.kind === 'agent') return { id: entity.id, entity: { kind: 'agent', step } };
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
function actionOf(origin: Origin, custom: boolean): 'reset' | 'delete' | null {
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

const POLICIES: readonly { readonly value: Policy; readonly label: string; readonly deliveryOnly: boolean }[] = [
  { value: 'repair_then_replan', label: 'Repair → Replan', deliveryOnly: true },
  { value: 'repair_only', label: 'Repair only', deliveryOnly: false },
  { value: 'pause_owner', label: 'Pause for owner', deliveryOnly: false },
];

type Entry = ReturnType<typeof useDrafts>['entries'][number];
type Roles = ComponentProps<typeof WorkflowDrawer>['roles'];

export function Workflows({ projectId }: { readonly projectId: string | null }) {
  const [scope, setScope] = useState<Scope>('global');
  const draftState = useState<Drafts>({});
  // Read once for the screen, so switching scope keeps the agents and subscriptions views.
  const agents = useLastReady(useView(AGENTS))?.agents ?? NO_AGENTS;
  const roles = useMemo(() => agentRoles(agents), [agents]);
  const providers = useProviders(useTransport());
  // Keyed by scope: the other scope's view, chosen workflow and editor never show through while its rows load.
  return <ScopedWorkflows key={scope} scope={scope} projectId={projectId} onScope={setScope} draftState={draftState} roles={roles} providers={providers} />;
}

interface ScopedWorkflowsProps {
  readonly roles: Roles;
  readonly providers: ReturnType<typeof useProviders>;
  readonly scope: Scope;
  readonly projectId: string | null;
  readonly onScope: (scope: Scope) => void;
  readonly draftState: DraftState;
}

function ScopedWorkflows({ scope, projectId, onScope, draftState, roles, providers }: ScopedWorkflowsProps) {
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
  if (rows === null) return <p className="p-4 text-sm text-muted-foreground md:p-8">Loading workflows…</p>;
  if (current === undefined) return <p className="p-4 text-sm text-muted-foreground md:p-8">No workflows yet.</p>;
  // Keyed by workflow: switching one drops the other's selection, Undo, open dialog and panel with it.
  return (
    <WorkflowEditor
      key={current.workflow.slug} {...drafts} {...calls} current={current} saved={replaceable} roles={roles} providers={providers} onSwitch={setSlug}
      scope={scope} projectId={target} canScope={projectId !== null} onScope={onScope}
    />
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
  readonly roles: Roles;
  /** Read once for the screen, so switching workflows or scope keeps the subscriptions view. */
  readonly providers: ReturnType<typeof useProviders>;
  readonly put: (workflow: WorkflowDefinition) => void;
  readonly drop: (slug: string) => void;
  readonly replaceInDrafts: (replacement: Replacement) => void;
  readonly onSwitch: (slug: string) => void;
}

/** One workflow being edited: its panel, header, notices, canvas, drawer and dialogs. */
function WorkflowEditor(props: WorkflowEditorProps) {
  const { entries, current, saved, scope, projectId, canScope, onScope, roles, providers: { providers, onOpenChange: askProviders }, put, drop, replaceInDrafts, onSwitch, socket, busy, error, run } = props;
  const [selection, setSelection] = useState<Selection | null>(null);
  /** The last removal, numbered so a newer one restarts its toast's wait. */
  const [undo, setUndo] = useState<{ readonly workflow: WorkflowDefinition; readonly text: string; readonly seq: number } | null>(null);
  const expireUndo = useCallback(() => setUndo(null), []);
  const [dialog, setDialog] = useState<'replace' | 'new' | 'confirm' | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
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

  return (
    <div className="relative flex h-full min-h-0">
      {panelOpen && <div aria-hidden className="fixed inset-0 z-30 bg-background/60 lg:hidden" onClick={() => setPanelOpen(false)} />}
      <WorkflowPalette
        entries={entries} current={current} onSwitch={onSwitch} onAdd={(id) => put(insertWorkflowStep(workflow, id))}
        projectScoped={scope === 'project'} open={panelOpen} onClose={() => setPanelOpen(false)}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <EditorHeader
          current={current} canSave={!busy && current.unsaved && problems.length === 0} busy={busy}
          scope={canScope ? scope : null} onScope={onScope} onPanel={() => setPanelOpen(true)} onPolicy={(onFailure) => put({ ...workflow, onFailure })}
          onDialog={(next) => (next === 'replace' && askProviders(true), setDialog(next))}
          onSave={() => change({ op: 'save', ...target, workflow: definitionOf(workflow) })}
        />
        {error !== null && <p role="alert" className="mx-2 mt-2 break-words text-sm text-destructive">{error}</p>}
        <ScopeBanner origin={current.origin} busy={busy} onReset={() => resetOrRemove('reset')} />
        <ProblemBanner notices={problems} onFix={fix} />
        <ModelBanner steps={stepsNeedingModel(workflow)} label={label} onPick={(step) => select(stepSelection(label, step))} />
        <div className="relative min-h-80 flex-1">
          <WorkflowCanvas
            workflow={workflow} selectedId={selection === null ? null : selection.id}
            onSelect={(entity) => select(selectionOf(label, entity))} onRemove={remove}
            onToggleStep={(step, enabled) => put({ ...workflow, steps: workflow.steps.map((each) => (each.step_name === step ? { ...each, enabled } : each)) })}
            onInsert={(id, at) => put(insertWorkflowStep(workflow, id, at))} providers={providers}
          />
          {undo !== null && (
            <UndoToast
              key={undo.seq} text={undo.text} onUndo={() => (put(undo.workflow), setUndo(null))} onExpire={expireUndo}
              className="absolute bottom-14 left-1/2 z-10 max-w-[calc(100%-1.5rem)] -translate-x-1/2 sm:bottom-3"
            />
          )}
        </div>
      </div>
      <WorkflowDrawer
        workflow={workflow} entity={selection === null ? null : selection.entity} providers={providers} roles={roles}
        onChange={put} onRemove={remove} onClose={() => setSelection(null)}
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
    </div>
  );
}

interface EditorHeaderProps {
  readonly current: Entry;
  /** The scope on screen; null when no project is chosen, so there is nothing to switch to. */
  readonly scope: Scope | null;
  readonly onScope: (scope: Scope) => void;
  readonly canSave: boolean;
  readonly busy: boolean;
  readonly onPanel: () => void;
  readonly onPolicy: (policy: Policy) => void;
  readonly onDialog: (dialog: 'replace' | 'new' | 'confirm') => void;
  readonly onSave: () => void;
}

/** The bar over the canvas. From 1024px the panel's switcher names the workflow and its kind, so only below it does the bar. */
function EditorHeader({ current, scope, onScope, canSave, busy, onPanel, onPolicy, onDialog, onSave }: EditorHeaderProps) {
  const { workflow } = current;
  return (
    <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
      {scope !== null && <ButtonGroup label="Workflow scope" options={SCOPE_OPTIONS} value={scope} onChange={onScope} />}
      <Button type="button" variant="outline" size="sm" className="max-w-48 lg:hidden" aria-label="Open workflow panel" onClick={onPanel}>
        <PanelLeft /> <span className="truncate">{workflow.title}</span>
      </Button>
      <KindBadge kind={workflow.kind} className="lg:hidden" />
      {current.tag !== null && <Badge variant="outline">{current.tag}</Badge>}
      <Badge variant="outline" className="text-muted-foreground">{workflow.usesWorktree ? 'Worktree' : 'Main checkout'}</Badge>
      <FailurePolicySelect workflow={workflow} onChange={onPolicy} />
      <span className="flex-1" />
      <Button type="button" variant="outline" size="sm" onClick={() => onDialog('replace')}><Replace /> Replace model</Button>
      <Button type="button" variant="outline" size="sm" onClick={() => onDialog('new')}><Plus /> New</Button>
      {current.action !== null && <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => onDialog('confirm')}>{current.action === 'delete' ? 'Delete' : 'Reset'}</Button>}
      <Button type="button" size="sm" disabled={!canSave} onClick={onSave}>Save</Button>
    </header>
  );
}

/** What happens when a step fails for good; replanning with Lead is Delivery's alone. */
function FailurePolicySelect({ workflow, onChange }: { readonly workflow: WorkflowDefinition; readonly onChange: (policy: Policy) => void }) {
  return (
    <Select value={workflow.onFailure} onValueChange={(value) => onChange(value as Policy)}>
      <SelectTrigger size="sm" aria-label="On failure" className="h-8 w-auto gap-1 text-xs">
        <span className="text-muted-foreground">On failure</span> <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {POLICIES.map((policy) => (
          <SelectItem key={policy.value} value={policy.value} disabled={policy.deliveryOnly && workflow.kind !== 'delivery'}>{policy.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Where This Project scope's workflow comes from: an override is reset to the global one in a click; an inherited one says saving overrides it. */
function ScopeBanner({ origin, busy, onReset }: { readonly origin: Origin; readonly busy: boolean; readonly onReset: () => void }) {
  if (origin === 'inherited') return <p role="status" className="mx-2 mt-2 text-[13px] text-muted-foreground">Inherited from global. Saving creates a project override.</p>;
  if (origin !== 'override') return null;
  return (
    <section aria-label="Project override" className="mx-2 mt-2 flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-card px-3 py-2 text-[13px]">
      <Badge variant="outline" className="border-primary/40 text-primary">Project override</Badge>
      <span className="min-w-0 flex-1">This project runs its own copy of this workflow.</span>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onReset}>Reset to global</Button>
    </section>
  );
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** What stops a save, in plain sentences, each with the quick fixes that clear it. */
function ProblemBanner({ notices, onFix }: { readonly notices: readonly Notice[]; readonly onFix: (fix: Fix) => void }) {
  if (notices.length === 0) return null;
  return (
    <section role="alert" className="mx-2 mt-2 flex flex-col gap-1.5 rounded-md border border-destructive/30 bg-[color-mix(in_oklab,var(--destructive)_8%,var(--card))] px-3 py-2 text-[13px]">
      <StatusBadge tone="failed" shape="pill" size="xs" className="text-[11px]"><AlertTriangle /> {plural(notices.length, 'issue', 'issues')}</StatusBadge>
      <ul className="flex flex-col gap-1">
        {notices.map((notice) => (
          <li key={notice.text} className="flex flex-wrap items-center gap-2">
            <StatusDot tone="failed" size="xs" />
            <span className="min-w-0">{notice.text}</span>
            {notice.fixes.map((each) => (
              <Button key={each.label} type="button" variant="outline" size="sm" className="h-5 px-1.5 text-[11px] hover:border-primary hover:text-primary" onClick={() => onFix(each)}>
                {each.label}
              </Button>
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The steps with no model yet: a click on one opens its models. Never a save error. */
function ModelBanner({ steps, label, onPick }: { readonly steps: readonly WorkflowStep[]; readonly label: Label; readonly onPick: (step: string) => void }) {
  if (steps.length === 0) return null;
  return (
    <section role="status" className="mx-2 mt-2 flex flex-wrap items-center gap-2 rounded-md border border-warning/28 bg-[color-mix(in_oklab,var(--warning)_7%,var(--card))] px-3 py-2 text-[13px]">
      <StatusBadge tone="needs_user" shape="pill" size="xs" className="text-[11px]">{plural(steps.length, 'step needs a model', 'steps need a model')}</StatusBadge>
      {steps.map((step) => (
        <Button key={step.step_name} type="button" variant="outline" size="sm" className="h-6 border-dashed border-warning/60 px-2 text-xs" onClick={() => onPick(step.step_name)}>
          {label(step.step_name)}
        </Button>
      ))}
      <span className="text-muted-foreground">It pauses for the owner before running. Saving is still allowed.</span>
    </section>
  );
}
