import {
  DEFAULT_WORKFLOW_TEMPLATES, STEP_BRIEF_MAX_CHARS, STEP_OUTPUT_KINDS, type StepOutputKind, type StepSlotConfig, type WorkflowDefinition, type WorkflowStep,
} from '@relay-v3/contract';
import { ChevronDown, ScrollText, Trash2 } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Button } from '../../ui/button';
import { cn } from '../../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';
import { Input } from '../../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../ui/sheet';
import { Switch } from '../../ui/switch';
import { Textarea } from '../../ui/textarea';
import type { Provider } from '../ModelPicker';
import { STEP_OUTPUT } from './step-output';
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
const editStep = (workflow: WorkflowDefinition, name: string, edit: (step: WorkflowStep) => WorkflowStep): WorkflowDefinition =>
  ({ ...workflow, steps: workflow.steps.map((step) => (step.step_name === name ? edit(step) : step)) });
const merge = (change: Partial<WorkflowStep>) => (step: WorkflowStep): WorkflowStep => ({ ...step, ...change });

/** A step with its brief set, or without one when `brief` is undefined: a save carries no blank brief. */
function withBrief(step: WorkflowStep, brief: string | undefined): WorkflowStep {
  const next: { -readonly [K in keyof WorkflowStep]: WorkflowStep[K] } = { ...step };
  if (brief === undefined) delete next.brief;
  else next.brief = brief;
  return next;
}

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
 * The one slide-over for every canvas edit, scoped to the item clicked: a step's output, brief, models, limits, Enabled and Remove;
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
  const edit = (change: Partial<WorkflowStep>) => onChange(editStep(workflow, step.step_name, merge(change)));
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

/** A step: its output and brief, its fallback models (model steps only; an adapter step has none of the three), its limits, Enabled and Remove. */
function StepBody({ workflow, step, providers, onChange, onRemove }: StepBodyProps) {
  const edit = (change: Partial<WorkflowStep>) => onChange(editStep(workflow, step.step_name, merge(change)));
  return (
    <>
      {hasModels(step) && (
        <>
          <OutputField step={step} kind={workflow.kind} onChange={(output) => edit({ output })} />
          <BriefField brief={step.brief} onChange={(brief) => onChange(editStep(workflow, step.step_name, (each) => withBrief(each, brief)))} />
          <Section title="Models">
            <SortableModelList
              slots={step.models} providers={providers}
              onMove={(from, to) => onChange(reorderStepModels(workflow, step.step_name, from, to))}
              onChange={(models) => edit({ models })}
            />
          </Section>
        </>
      )}
      <Collapsible className="flex flex-col gap-2">
        <FoldTrigger title="Limits" summary={`${step.max_retries} ${step.max_retries === 1 ? 'retry' : 'retries'} · ${minutesOf(step.timeout_ms)}m`} />
        <CollapsibleContent className="grid grid-cols-3 gap-2">
          <Field label="Max retries" min={0} value={String(step.max_retries)} parse={(text) => wholeAtLeast(text, 0)} onCommit={(value) => edit({ max_retries: value ?? 0 })} />
          <Field label="Time limit (min)" min={1} value={minutesOf(step.timeout_ms)} parse={(text) => wholeAtLeast(text, 1)} onCommit={(value) => edit({ timeout_ms: (value ?? 1) * MINUTE })} />
          <Field label="Idle limit (min)" min={1} value={minutesOf(step.idle_timeout_ms)} parse={(text) => (text === '' ? null : wholeAtLeast(text, 1))} onCommit={(value) => edit({ idle_timeout_ms: value === null ? null : value * MINUTE })} />
        </CollapsibleContent>
      </Collapsible>
      <EnabledRow enabled={step.enabled} onChange={(enabled) => edit({ enabled })} />
      <RemoveButton label="Remove step" onClick={onRemove} />
    </>
  );
}

/** A fold's trigger: its title, a muted summary of what it holds, and a chevron that turns as it opens. */
function FoldTrigger({ title, icon, summary }: { readonly title: string; readonly icon?: ReactNode; readonly summary: string }) {
  return (
    <CollapsibleTrigger className="group/fold flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left text-xs font-medium text-muted-foreground hover:text-foreground">
      {icon}
      <span>{title}</span>
      <span className="ml-auto truncate font-normal group-data-[state=open]/fold:invisible">{summary}</span>
      <ChevronDown className="size-3.5 shrink-0 transition-transform group-data-[state=open]/fold:rotate-180" />
    </CollapsibleTrigger>
  );
}

/**
 * What a model step leaves behind. A review always gives its verdict, so its select is locked there; no other step
 * may. An unset output is whatever the step type implies, shown as the placeholder.
 */
function OutputField({ step, kind, onChange }: { readonly step: WorkflowStep; readonly kind: WorkflowDefinition['kind']; readonly onChange: (output: StepOutputKind) => void }) {
  const id = useId();
  const review = step.step_type === 'review';
  const value = review ? 'verdict' : step.output;
  const hint = review ? 'Review steps always return a verdict.'
    : kind === 'thinking' ? 'The next step reads this as its input.'
      : value === undefined ? 'What the step leaves follows from its type.' : STEP_OUTPUT[value].description;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">Output</label>
      <Select value={value} disabled={review} onValueChange={(next) => onChange(next as StepOutputKind)}>
        <SelectTrigger id={id} className="w-full"><SelectValue placeholder="Step default" /></SelectTrigger>
        <SelectContent>
          {STEP_OUTPUT_KINDS.map((output) => {
            const Icon = STEP_OUTPUT[output].icon;
            return (
              <SelectItem key={output} value={output} disabled={(output === 'verdict') !== review}>
                <Icon className="text-muted-foreground" />{STEP_OUTPUT[output].label}
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

const count = (n: number): string => n.toLocaleString('en-US');

/**
 * A model step's playbook brief, folded behind a two-line peek. Every keystroke commits (a blank brief commits as
 * none); one over the limit is committed too, so the screen's problems block Save while the field says why.
 */
function BriefField({ brief, onChange }: { readonly brief: string | undefined; readonly onChange: (brief: string | undefined) => void }) {
  const id = useId();
  const hintId = useId();
  const [text, setText] = useState(brief ?? '');
  const [shown, setShown] = useState(brief);
  const committed = (value: string): string | undefined => (value.trim() === '' ? undefined : value);
  if (shown !== brief) {
    // the saved brief changed (an Undo, another edit): show it, unless it is what the text already commits
    setShown(brief);
    if (committed(text) !== brief) setText(brief ?? '');
  }
  const over = text.length > STEP_BRIEF_MAX_CHARS;
  const change = (value: string) => {
    setText(value);
    if (committed(value) !== brief) onChange(committed(value));
  };
  return (
    <Collapsible defaultOpen={over} className="group/brief flex flex-col gap-2">
      <FoldTrigger title="Step brief" icon={<ScrollText className="size-3.5" />} summary={brief === undefined ? 'none' : `${count(brief.length)} chars`} />
      {brief !== undefined && <p data-slot="brief-peek" className="line-clamp-2 text-xs text-muted-foreground italic group-data-[state=open]/brief:hidden">{brief}</p>}
      <CollapsibleContent className="flex flex-col gap-1.5">
        <Textarea
          id={id} aria-label="Step brief" aria-describedby={hintId} aria-invalid={over} rows={6} value={text}
          placeholder="Optional. What this step should focus on, added to its agent's instructions for this step only."
          className="max-h-64 text-xs md:text-xs" onChange={(event) => change(event.currentTarget.value)}
        />
        <div id={hintId} className="flex justify-between gap-2 text-[11px] text-muted-foreground">
          <span>Adds to the agent's instructions for this step only.</span>
          <span className={cn('shrink-0 tabular-nums', over && 'text-destructive')}>{count(text.length)} / {count(STEP_BRIEF_MAX_CHARS)}</span>
        </div>
        {over && <p role="alert" className="text-xs text-destructive">Keep the brief under {count(STEP_BRIEF_MAX_CHARS)} characters; move standing guidance into the agent's instructions.</p>}
      </CollapsibleContent>
    </Collapsible>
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
