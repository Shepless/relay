import { DEFAULT_WORKFLOW_TEMPLATES, type StepSlotConfig, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import { Trash2 } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../ui/sheet';
import { Switch } from '../../ui/switch';
import type { Provider } from '../ModelPicker';
import { reorderStepModels } from './workflow-model';
import { SlotModelPicker, slotLabels, SlotTuning, SortableModelList } from './SortableModelList';

/** The one canvas item the drawer edits: the Trigger, a step card, one of its model circles, or its agent circle. */
type WorkflowEntity =
  | { readonly kind: 'trigger' }
  | { readonly kind: 'step'; readonly step: string; readonly label: string }
  | { readonly kind: 'model'; readonly step: string; readonly slot: number }
  | { readonly kind: 'agent'; readonly step: string };

interface WorkflowDrawerProps {
  readonly workflow: WorkflowDefinition;
  /** What was clicked on the canvas; null keeps the drawer closed. */
  readonly entity: WorkflowEntity | null;
  readonly providers: readonly Provider[];
  /** The agent roles a model step can run as: `agentRoles` of `global.agents.list`. */
  readonly roles: readonly { readonly id: string; readonly label: string }[];
  /** Every edit is the whole draft: the screen keeps dirty tracking and Undo. */
  readonly onChange: (workflow: WorkflowDefinition) => void;
  /** Remove the step or the model slot shown, through the canvas trash's own removal and Undo. */
  readonly onRemove: (entity: WorkflowEntity) => void;
  readonly onClose: () => void;
}

const TRIGGER: Readonly<Record<WorkflowDefinition['kind'], { readonly title: string; readonly summary: string }>> = {
  delivery: { title: 'Slice ready', summary: 'Runs each time a slice is started, from its plan.' },
  thinking: { title: 'Task requested', summary: 'Runs each time an agent or the owner asks for this task.' },
  release: { title: 'Release prepared', summary: 'Runs when a milestone’s last slice is merged and its release is prepared.' },
};

type Role = WorkflowDrawerProps['roles'][number];

/** A role id as it reads before an agent names it: `ui-designer` → `Ui designer`. */
const roleLabel = (id: string): string => (id.charAt(0).toUpperCase() + id.slice(1)).replaceAll('-', ' ');

/** The roles the built-in workflows' model steps run as, read once from their templates. */
const BUILT_IN_ROLES: readonly string[] = [...new Set(Object.values(DEFAULT_WORKFLOW_TEMPLATES).flatMap((template) => template.steps.flatMap((step) => (step.role === null ? [] : [step.role]))))];

/** The roles a step can run as: the built-in ones, then each agent's (an agent's name labels its role), never empty. */
export function agentRoles(agents: readonly { readonly role: string; readonly name: string }[]): readonly Role[] {
  const roles = new Map(BUILT_IN_ROLES.map((id) => [id, { id, label: roleLabel(id) }]));
  for (const agent of agents) roles.set(agent.role, { id: agent.role, label: agent.name });
  return [...roles.values()];
}

const MINUTE = 60_000;
const editStep = (workflow: WorkflowDefinition, name: string, edit: Partial<WorkflowStep>): WorkflowDefinition =>
  ({ ...workflow, steps: workflow.steps.map((step) => (step.step_name === name ? { ...step, ...edit } : step)) });

/** The drawer's title: each entity names itself once, so its body never repeats it. */
function titleOf(workflow: WorkflowDefinition, entity: WorkflowEntity, providers: readonly Provider[]): string {
  switch (entity.kind) {
    case 'trigger': return TRIGGER[workflow.kind].title;
    case 'step': return entity.label;
    case 'agent': return 'Agent';
    case 'model': {
      const slot = workflow.steps.find((step) => step.step_name === entity.step)?.models[entity.slot];
      return slot === undefined ? `Model ${entity.slot + 1}` : `Model ${entity.slot + 1}: ${slotLabels(providers, slot).model}`;
    }
  }
}

/**
 * The one slide-over for every canvas edit, scoped to the item clicked: a step's models, limits, Enabled and Remove;
 * a model slot's picker, Effort, Speed and Remove; an agent's role; or the Trigger's summary. Nothing else shows.
 */
export function WorkflowDrawer({ workflow, entity, providers, roles, onChange, onRemove, onClose }: WorkflowDrawerProps) {
  const step = entity === null || entity.kind === 'trigger' ? undefined : workflow.steps.find((each) => each.step_name === entity.step);
  const open = entity !== null && (entity.kind === 'trigger' || (step !== undefined && (entity.kind !== 'model' || step.models[entity.slot] !== undefined)));
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      {open && (
        <SheetContent className="gap-0 overflow-y-auto md:w-full md:max-w-sm">
          <SheetHeader className="border-b pr-10">
            <SheetTitle className="truncate">{titleOf(workflow, entity, providers)}</SheetTitle>
            <SheetDescription className="sr-only">Edit this item of the workflow.</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-4 p-4">
            {entity.kind === 'trigger' ? (
              <p className="text-sm text-muted-foreground">{TRIGGER[workflow.kind].summary}</p>
            ) : (
              step !== undefined && <EntityBody key={keyOf(entity)} workflow={workflow} entity={entity} step={step} providers={providers} roles={roles} onChange={onChange} onRemove={onRemove} />
            )}
          </div>
        </SheetContent>
      )}
    </Sheet>
  );
}

type StepEntity = Exclude<WorkflowEntity, { readonly kind: 'trigger' }>;

/** One key per canvas item, so switching items remounts the body and none of its state carries over. */
const keyOf = (entity: StepEntity): string => (entity.kind === 'model' ? `model:${entity.step}:${entity.slot}` : `${entity.kind}:${entity.step}`);

/** The body for a step, model slot or agent entity: only that entity's controls. */
function EntityBody({ workflow, entity, step, providers, roles, onChange, onRemove }: Omit<WorkflowDrawerProps, 'entity' | 'onClose'> & { readonly entity: StepEntity; readonly step: WorkflowStep }) {
  const edit = (change: Partial<WorkflowStep>) => onChange(editStep(workflow, step.step_name, change));
  switch (entity.kind) {
    case 'step': return <StepBody workflow={workflow} step={step} providers={providers} onChange={onChange} onRemove={() => onRemove(entity)} />;
    case 'model': return <ModelBody step={step} slot={entity.slot} providers={providers} onChange={(models) => edit({ models })} onRemove={() => onRemove(entity)} />;
    case 'agent': return <AgentBody step={step} roles={roles} onRole={(role) => edit({ role })} />;
  }
}

const minutesOf = (ms: number | null): string => (ms === null ? '' : String(ms / MINUTE));
/** A whole number at least `min`, else undefined (refused). */
const wholeAtLeast = (text: string, min: number): number | undefined => (/^\d+$/.test(text) && Number(text) >= min ? Number(text) : undefined);
const hasModels = (step: WorkflowStep): boolean => step.step_type === 'agent' || step.step_type === 'review' || step.step_type === 'repair';

interface StepBodyProps {
  readonly workflow: WorkflowDefinition;
  readonly step: WorkflowStep;
  readonly providers: readonly Provider[];
  readonly onChange: (workflow: WorkflowDefinition) => void;
  readonly onRemove: () => void;
}

/** A step: its fallback models (model steps only), its limits, Enabled and Remove. */
function StepBody({ workflow, step, providers, onChange, onRemove }: StepBodyProps) {
  const edit = (change: Partial<WorkflowStep>) => onChange(editStep(workflow, step.step_name, change));
  return (
    <>
      {hasModels(step) && (
        <Section title="Models">
          <SortableModelList
            slots={step.models} providers={providers}
            onMove={(from, to) => onChange(reorderStepModels(workflow, step.step_name, from, to))}
            onChange={(models) => edit({ models })}
          />
        </Section>
      )}
      <Section title="Limits">
        <div className="grid grid-cols-3 gap-2">
          <Field label="Max retries" min={0} value={String(step.max_retries)} parse={(text) => wholeAtLeast(text, 0)} onCommit={(value) => edit({ max_retries: value ?? 0 })} />
          <Field label="Time limit (min)" min={1} value={minutesOf(step.timeout_ms)} parse={(text) => wholeAtLeast(text, 1)} onCommit={(value) => edit({ timeout_ms: (value ?? 1) * MINUTE })} />
          <Field label="Idle limit (min)" min={1} value={minutesOf(step.idle_timeout_ms)} parse={(text) => (text === '' ? null : wholeAtLeast(text, 1))} onCommit={(value) => edit({ idle_timeout_ms: value === null ? null : value * MINUTE })} />
        </div>
      </Section>
      <EnabledRow enabled={step.enabled} onChange={(enabled) => edit({ enabled })} />
      <RemoveButton label="Remove step" onClick={onRemove} />
    </>
  );
}

interface ModelBodyProps {
  readonly step: WorkflowStep;
  readonly slot: number;
  readonly providers: readonly Provider[];
  readonly onChange: (models: readonly StepSlotConfig[]) => void;
  readonly onRemove: () => void;
}

/** One model slot: its picker inline, its Effort and Speed, and Remove. */
function ModelBody({ step, slot, providers, onChange, onRemove }: ModelBodyProps) {
  const current = step.models[slot];
  if (current === undefined) return null;
  const replace = (next: StepSlotConfig) => onChange(step.models.map((each, at) => (at === slot ? next : each)));
  return (
    <>
      <div className="flex flex-col overflow-hidden rounded-md border">
        <SlotModelPicker providers={providers} slot={current} inStack={step.models} onPick={replace} />
      </div>
      <SlotTuning slot={current} providers={providers} onChange={replace} />
      <RemoveButton label="Remove model" onClick={onRemove} />
    </>
  );
}

/** An agent circle: the role its step runs as, and how it is tried. */
function AgentBody({ step, roles, onRole }: { readonly step: WorkflowStep; readonly roles: WorkflowDrawerProps['roles']; readonly onRole: (role: string) => void }) {
  const id = useId();
  const known = roles.find((each) => each.id === step.role);
  // a step's own role is always offered, even one no agent or built-in workflow names
  const options = known !== undefined || step.role === null ? roles : [...roles, { id: step.role, label: roleLabel(step.role) }];
  const role = known?.label ?? step.role ?? 'no role';
  const count = step.models.length;
  return (
    <>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={id} className="text-xs text-muted-foreground">Role</label>
        <Select value={step.role ?? undefined} onValueChange={onRole}>
          <SelectTrigger id={id} className="w-full"><SelectValue placeholder="Choose a role" /></SelectTrigger>
          <SelectContent>
            {options.map((each) => <SelectItem key={each.id} value={each.id}>{each.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <p className="text-sm text-muted-foreground">
        {count === 0 ? `Runs as ${role} once a model is picked.` : `Runs as ${role}, trying its ${count === 1 ? 'model' : `${count} models in order`}.`}
      </p>
    </>
  );
}

const Section = ({ title, children }: { readonly title: string; readonly children: ReactNode }) => (
  <section className="flex flex-col gap-2">
    <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
    {children}
  </section>
);

interface FieldProps {
  readonly label: string;
  /** The least whole number the field takes; its arrows stop there. */
  readonly min: number;
  readonly value: string;
  readonly parse: (text: string) => number | null | undefined;
  readonly onCommit: (value: number | null) => void;
}

/**
 * A whole-number picker that commits each valid value as it is typed or stepped by its arrows; on blur, text `parse`
 * refuses (or the browser cannot read as a number) puts the saved value back.
 */
function Field({ label, min, value, parse, onCommit }: FieldProps) {
  const id = useId();
  const [text, setText] = useState(value);
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    // the saved value changed (a commit, or another edit): show it
    setShown(value);
    setText(value);
  }
  /** What `input` holds as a value to save, or undefined when it holds none. */
  const read = (input: HTMLInputElement) => (input.validity.badInput ? undefined : parse(input.value.trim()));
  const change = (input: HTMLInputElement) => {
    setText(input.value);
    const parsed = read(input);
    if (parsed !== undefined && input.value.trim() !== value) onCommit(parsed);
  };
  const blur = (input: HTMLInputElement) => {
    if (read(input) === undefined) setText(value);
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="truncate text-[11px] text-muted-foreground">{label}</label>
      <Input
        id={id} type="number" min={min} step={1} inputMode="numeric" value={text} className="h-8"
        onChange={(event) => change(event.currentTarget)} onBlur={(event) => blur(event.currentTarget)}
      />
    </div>
  );
}

function EnabledRow({ enabled, onChange }: { readonly enabled: boolean; readonly onChange: (enabled: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-2">
      <label htmlFor={id} className="text-sm">Enabled</label>
      <Switch id={id} checked={enabled} onCheckedChange={onChange} />
    </div>
  );
}

const RemoveButton = ({ label, onClick }: { readonly label: string; readonly onClick: () => void }) => (
  <Button type="button" variant="outline" size="sm" className="w-fit text-destructive hover:text-destructive" onClick={onClick}>
    <Trash2 /> {label}
  </Button>
);
