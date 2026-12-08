import { workflowProblems, workflowWarnings, type RpcInput, type Workflow, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import { AlertTriangle, PanelLeft, Plus, Replace } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ComponentProps } from 'react';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';

/**
 * Workflows (`#/workflows`): the host's workflows, edited one at a time on a canvas. Every edit is a draft kept per
 * workflow until Save; a removal can be undone once. Global scope only: no call names a project.
 */

type DrawerEntity = NonNullable<ComponentProps<typeof WorkflowDrawer>['entity']>;
type Selection = { readonly id: string; readonly entity: DrawerEntity };
type Notice = ReturnType<typeof formatWorkflowProblems>[number];
type Fix = Notice['fixes'][number];
type Policy = WorkflowDefinition['onFailure'];

const WORKFLOWS = { name: 'workflows' } as const;
const AGENTS = { name: 'agents' } as const;
const UNDO_MS = 6_000;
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

/** Saved rows plus each workflow's draft; a draft equal to its row is dropped, so dirty means "differs from saved". */
function useDrafts(rows: readonly Workflow[]) {
  const [drafts, setDrafts] = useState<Readonly<Record<string, WorkflowDefinition>>>({});
  const stored = useMemo(() => new Map(rows.map((row) => [row.slug, row])), [rows]);
  useEffect(() => {
    setDrafts((now) => {
      const kept = Object.entries(now).filter(([slug, draft]) => { const row = stored.get(slug); return row === undefined || !same(row, draft); });
      return kept.length === Object.keys(now).length ? now : Object.fromEntries(kept);
    });
  }, [stored]);
  const drop = useCallback((slug: string) => setDrafts((now) => (slug in now ? Object.fromEntries(Object.entries(now).filter(([key]) => key !== slug)) : now)), []);
  /** A draft back to what is saved (an Undo, a toggle turned back) is no draft: kept, it would hide a later server change. */
  const put = useCallback((workflow: WorkflowDefinition) => {
    const row = stored.get(workflow.slug);
    if (row !== undefined && same(row, workflow)) drop(workflow.slug);
    else setDrafts((now) => ({ ...now, [workflow.slug]: workflow }));
  }, [stored, drop]);
  const entries = useMemo(() => {
    const saved = rows.map((row) => {
      const draft = drafts[row.slug];
      return { workflow: draft ?? definitionOf(row), custom: !row.builtIn, unsaved: draft !== undefined && !same(row, draft), saved: true };
    });
    const fresh = Object.values(drafts).filter((draft) => !stored.has(draft.slug)).map((workflow) => ({ workflow, custom: true, unsaved: true, saved: false }));
    return [...saved, ...fresh].map((entry) => ({ ...entry, needsModel: stepsNeedingModel(entry.workflow).length > 0 }));
  }, [rows, drafts, stored]);
  return { entries, put, drop };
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
type Agents = NonNullable<Parameters<typeof workflowWarnings>[1]>;

export function Workflows() {
  const rows = useLastReady(useView(WORKFLOWS))?.workflows ?? null;
  const globalRows = useMemo(() => (rows ?? []).filter((row) => row.scope === 'global').map((row) => row.workflow), [rows]);
  const agents = useLastReady(useView(AGENTS))?.agents ?? NO_AGENTS;
  const roles = useMemo(() => agentRoles(agents), [agents]);
  const drafts = useDrafts(globalRows);
  const providers = useProviders(useTransport());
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
      key={current.workflow.slug} {...drafts} {...calls} current={current} saved={globalRows} roles={roles} agents={agents} providers={providers} onSwitch={setSlug}
    />
  );
}

type Calls = ReturnType<typeof useCalls>;

interface WorkflowEditorProps extends Calls {
  readonly entries: readonly Entry[];
  readonly current: Entry;
  /** The saved workflows, as Replace model changes them. */
  readonly saved: readonly WorkflowDefinition[];
  readonly roles: Roles;
  /** Which roles change files, for the no-worktree warning. */
  readonly agents: Agents;
  /** Read once for the screen, so switching workflows keeps the subscriptions view. */
  readonly providers: ReturnType<typeof useProviders>;
  readonly put: (workflow: WorkflowDefinition) => void;
  readonly drop: (slug: string) => void;
  readonly onSwitch: (slug: string) => void;
}

/** One workflow being edited: its panel, header, notices, canvas, drawer and dialogs. */
function WorkflowEditor(props: WorkflowEditorProps) {
  const { entries, current, saved, roles, agents, providers: { providers, onOpenChange: askProviders }, put, drop, onSwitch, socket, busy, error, run } = props;
  const [selection, setSelection] = useState<Selection | null>(null);
  const [undo, setUndo] = useState<{ readonly workflow: WorkflowDefinition; readonly text: string } | null>(null);
  const [dialog, setDialog] = useState<'replace' | 'new' | 'confirm' | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const workflow = current.workflow;
  const label = useStepLabels(workflow);
  useEffect(() => {
    if (undo === null) return;
    const timer = setTimeout(() => setUndo(null), UNDO_MS);
    return () => clearTimeout(timer);
  }, [undo]);

  const select = (next: Selection | null) => {
    if (next !== null) askProviders(true);
    setSelection(next);
  };
  const remove = (entity: Parameters<typeof removal>[2]) => {
    const removed = removal(workflow, label, entity);
    if (removed === null) return;
    put(removed.next);
    setUndo({ workflow, text: removed.text });
    setSelection(null);
  };
  const fix = (each: Fix) => ('edit' in each ? put(applyWorkflowEdit(workflow, each.edit)) : select(stepSelection(label, each.openStep)));
  const problems = formatWorkflowProblems(workflow, workflowProblems(workflow));
  const change = (input: RpcInput<'global.workflows.change'>, then?: () => void) => run(() => socket.call('global.workflows.change', input), then);
  const confirm = () => {
    setDialog(null);
    const { slug } = workflow;
    if (!current.saved) return drop(slug);
    if (current.custom) return change({ op: 'remove', slug }, () => drop(slug));
    change({ op: 'reset', slug }, () => drop(slug));
  };
  const closeDialog = (open: boolean) => !open && setDialog(null);

  return (
    <div className="relative flex h-full min-h-0">
      {panelOpen && <div aria-hidden className="fixed inset-0 z-30 bg-background/60 lg:hidden" onClick={() => setPanelOpen(false)} />}
      <WorkflowPalette
        entries={entries} current={current} onSwitch={onSwitch} onAdd={(id) => put(insertWorkflowStep(workflow, id))}
        open={panelOpen} onClose={() => setPanelOpen(false)}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <EditorHeader
          current={current} canSave={!busy && current.unsaved && problems.length === 0} busy={busy}
          onPanel={() => setPanelOpen(true)} onPolicy={(onFailure) => put({ ...workflow, onFailure })}
          onDialog={(next) => (next === 'replace' && askProviders(true), setDialog(next))}
          onSave={() => change({ op: 'save', workflow: definitionOf(workflow) })}
        />
        {error !== null && <p role="alert" className="mx-2 mt-2 break-words text-sm text-destructive">{error}</p>}
        <ProblemBanner notices={problems} onFix={fix} />
        <WorktreeBanner warnings={workflowWarnings(workflow, agents)} />
        <ModelBanner steps={stepsNeedingModel(workflow)} label={label} onPick={(step) => select(stepSelection(label, step))} />
        <div className="relative min-h-80 flex-1">
          <WorkflowCanvas
            workflow={workflow} selectedId={selection === null ? null : selection.id}
            onSelect={(entity) => select(selectionOf(label, entity))} onRemove={remove}
            onToggleStep={(step, enabled) => put({ ...workflow, steps: workflow.steps.map((each) => (each.step_name === step ? { ...each, enabled } : each)) })}
            onInsert={(id, at) => put(insertWorkflowStep(workflow, id, at))}
          />
          {undo !== null && <UndoToast text={undo.text} onUndo={() => (put(undo.workflow), setUndo(null))} />}
        </div>
      </div>
      <WorkflowDrawer
        workflow={workflow} entity={selection === null ? null : selection.entity} providers={providers} roles={roles}
        onChange={put} onRemove={remove} onClose={() => setSelection(null)}
      />
      <ReplaceModelDialog
        open={dialog === 'replace'} onOpenChange={closeDialog} workflows={saved} providers={providers}
        onReplace={({ from, to }) => run(() => socket.call('global.workflows.replaceModel', { from, to }), () => setDialog(null))}
      />
      <NewWorkflowDialog
        open={dialog === 'new'} onOpenChange={closeDialog} workflows={entries.map((entry) => entry.workflow)}
        onCreate={(created) => (put(created), onSwitch(created.slug))}
      />
      <ConfirmWorkflowDialog
        open={dialog === 'confirm'} onOpenChange={closeDialog} action={current.custom ? 'delete' : 'reset'} workflowTitle={workflow.title} onConfirm={confirm}
      />
    </div>
  );
}

interface EditorHeaderProps {
  readonly current: Entry;
  readonly canSave: boolean;
  readonly busy: boolean;
  readonly onPanel: () => void;
  readonly onPolicy: (policy: Policy) => void;
  readonly onDialog: (dialog: 'replace' | 'new' | 'confirm') => void;
  readonly onSave: () => void;
}

/** The bar over the canvas. From 1024px the panel's switcher names the workflow and its kind, so only below it does the bar. */
function EditorHeader({ current, canSave, busy, onPanel, onPolicy, onDialog, onSave }: EditorHeaderProps) {
  const { workflow } = current;
  return (
    <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
      <Button type="button" variant="outline" size="sm" className="max-w-48 lg:hidden" aria-label="Open workflow panel" onClick={onPanel}>
        <PanelLeft /> <span className="truncate">{workflow.title}</span>
      </Button>
      <KindBadge kind={workflow.kind} className="lg:hidden" />
      {current.custom && <Badge variant="outline">Custom</Badge>}
      <Badge variant="outline" className="text-muted-foreground">{workflow.usesWorktree ? 'Worktree' : 'Main checkout'}</Badge>
      <FailurePolicySelect workflow={workflow} onChange={onPolicy} />
      <span className="flex-1" />
      <Button type="button" variant="outline" size="sm" onClick={() => onDialog('replace')}><Replace /> Replace model</Button>
      <Button type="button" variant="outline" size="sm" onClick={() => onDialog('new')}><Plus /> New</Button>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => onDialog('confirm')}>{current.custom ? 'Delete' : 'Reset'}</Button>
      <Button type="button" size="sm" disabled={!canSave} onClick={onSave}>Save</Button>
    </header>
  );
}

/** `Removed "Review"` with Undo, for the last removal only. */
function UndoToast({ text, onUndo }: { readonly text: string; readonly onUndo: () => void }) {
  return (
    <div role="status" className="absolute bottom-14 left-1/2 z-10 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 sm:bottom-3 items-center gap-3 rounded-md border bg-popover px-3 py-2 text-sm shadow-md">
      <span className="truncate">{text}</span>
      <Button type="button" size="sm" variant="outline" onClick={onUndo}>Undo</Button>
    </div>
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

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** What stops a save, in plain sentences, each with the quick fixes that clear it. */
function ProblemBanner({ notices, onFix }: { readonly notices: readonly Notice[]; readonly onFix: (fix: Fix) => void }) {
  if (notices.length === 0) return null;
  return (
    <section role="alert" className="mx-2 mt-2 flex flex-col gap-1.5 rounded-md border border-destructive/30 bg-[color-mix(in_oklab,var(--destructive)_8%,var(--card))] px-3 py-2 text-[13px]">
      <span className="flex w-fit items-center gap-1 rounded-full bg-destructive/16 px-2 py-0.5 text-[11px] font-medium text-destructive">
        <AlertTriangle className="size-3" /> {plural(notices.length, 'issue', 'issues')}
      </span>
      <ul className="flex flex-col gap-1">
        {notices.map((notice) => (
          <li key={notice.text} className="flex flex-wrap items-center gap-2">
            <span aria-hidden className="size-1 shrink-0 rounded-full bg-destructive" />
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
      <span className="rounded-full bg-warning/16 px-2 py-0.5 text-[11px] font-medium text-warning">{plural(steps.length, 'step needs a model', 'steps need a model')}</span>
      {steps.map((step) => (
        <Button key={step.step_name} type="button" variant="outline" size="sm" className="h-6 border-dashed border-warning/60 px-2 text-xs" onClick={() => onPick(step.step_name)}>
          {label(step.step_name)}
        </Button>
      ))}
      <span className="text-muted-foreground">It pauses for the owner before running. Saving is still allowed.</span>
    </section>
  );
}

/** Steps whose role changes files in a workflow with no worktree: allowed, so a calm note, never a save error. */
function WorktreeBanner({ warnings }: { readonly warnings: readonly string[] }) {
  if (warnings.length === 0) return null;
  return (
    <section role="note" aria-label="Worktree warning" className="mx-2 mt-2 flex flex-col gap-1 rounded-md border border-warning/28 bg-[color-mix(in_oklab,var(--warning)_7%,var(--card))] px-3 py-2 text-[13px]">
      <Badge variant="warning" className="w-fit rounded-full text-[11px]">
        <AlertTriangle /> {plural(warnings.length, 'warning', 'warnings')}
      </Badge>
      <ul className="flex flex-col gap-0.5">
        {warnings.map((warning) => <li key={warning} className="min-w-0 break-words">{warning}</li>)}
      </ul>
      <span className="text-muted-foreground">Saving is still allowed.</span>
    </section>
  );
}
