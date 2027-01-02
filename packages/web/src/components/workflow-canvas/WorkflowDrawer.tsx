import {
  allowedStepOutputs, fansOut, isModelStepType, STEP_BRIEF_MAX_CHARS, STEP_OUTPUT_KINDS, type StepOutputKind, type StepSlotConfig, type WorkflowDefinition, type WorkflowStep,
} from '@relay-v3/contract';
import { useId, useState, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible';
import { Input } from '../../ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select';
import { Switch } from '../../ui/switch';
import { SegmentedControl } from '../relay/SegmentedControl';
import { Textarea } from '../../ui/textarea';
import type { Provider } from '../ModelPicker';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { Sheet } from '../relay/Templates';
import { CheckPicker } from './CheckPicker';
import { STEP_OUTPUT } from './step-output';
import { isChecksStep, moveWorkflowStep, parseLimitMinutes, stepLimits, renameWorkflowStep, reorderStepModels, stepNameProblem, stepSlug } from './workflow-model';
import { SlotModelPicker, slotLabels, SlotTuning, SortableModelList } from './SortableModelList';
import { ExitPresence } from '../../ui/presence';

/** The one canvas item the drawer edits: the Trigger, a step card, or one of its model circles. */
type WorkflowEntity =
  | { readonly kind: 'trigger' }
  | { readonly kind: 'step'; readonly step: string; readonly label: string }
  | { readonly kind: 'model'; readonly step: string; readonly slot: number };

interface WorkflowDrawerProps {
  readonly workflow: WorkflowDefinition;
  /** What was clicked on the canvas; null keeps the drawer closed. */
  readonly entity: WorkflowEntity | null;
  readonly providers: readonly Provider[];
  /** The project whose checks a step picks from; absent in Global scope, where names are typed. */
  readonly projectId?: string | undefined;
  /** Every edit is the whole draft: the screen keeps dirty tracking and Undo. */
  readonly onChange: (workflow: WorkflowDefinition) => void;
  /** Remove the step or the model slot shown, through the canvas trash's own removal and Undo. */
  readonly onRemove: (entity: WorkflowEntity) => void;
  /** Swap the step with its neighbour on the spine, through the screen's own Undo. */
  readonly onMove: (step: string, direction: 'earlier' | 'later') => void;
  /** The open step was renamed (the draft already carries it): the screen points its selection at the new name so the drawer stays open. */
  readonly onRenamed: (step: string) => void;
  readonly onClose: () => void;
  /** The screen's Undo for an edit made from the drawer: the modal sheet covers the canvas, so it shows here instead. */
  readonly undo?: ReactNode;
}

const TRIGGER: Readonly<Record<WorkflowDefinition['kind'], { readonly title: string; readonly summary: string }>> = {
  delivery: { title: 'Slice ready', summary: 'Runs each time a slice is started, from its plan.' },
  thinking: { title: 'Task requested', summary: 'Runs each time an agent or the owner asks for this task.' },
  release: { title: 'Release prepared', summary: 'Runs when a milestone’s last slice is merged and its release is prepared.' },
};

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

/** A step running just the checks named, or all of them when none is: a save carries no empty list. */
function withCheckNames(step: WorkflowStep, checkNames: readonly string[]): WorkflowStep {
  const next: { -readonly [K in keyof WorkflowStep]: WorkflowStep[K] } = { ...step };
  if (checkNames.length > 0) next.checkNames = checkNames;
  else delete next.checkNames;
  return next;
}

/** A step running `width` models at once; 1 is the default, which a save leaves out. */
function withParallelModels(step: WorkflowStep, width: 1 | 2 | 3): WorkflowStep {
  const next: { -readonly [K in keyof WorkflowStep]: WorkflowStep[K] } = { ...step };
  if (width > 1) next.parallelModels = width;
  else delete next.parallelModels;
  return next;
}

/** A step after an edit, with parallel models cleared when the edit left it somewhere that cannot run them. */
function settled(step: WorkflowStep, workflow: WorkflowDefinition): WorkflowStep {
  return step.parallelModels !== undefined && step.parallelModels > 1 && !fansOut(step, workflow) ? withParallelModels(step, 1) : step;
}

/** The drawer's title: each entity names itself once, so its body never repeats it. */
function titleOf(workflow: WorkflowDefinition, entity: WorkflowEntity, providers: readonly Provider[]): string {
  switch (entity.kind) {
    case 'trigger': return TRIGGER[workflow.kind].title;
    case 'step': return entity.label;
    case 'model': {
      const slot = workflow.steps.find((step) => step.step_name === entity.step)?.models[entity.slot];
      return slot === undefined ? `Model ${entity.slot + 1}` : `Model ${entity.slot + 1}: ${slotLabels(providers, slot).model}`;
    }
  }
}

/**
 * The one slide-over for every canvas edit, scoped to the item clicked: a step's output, brief, models, limits, Enabled and Remove;
 * a model slot's picker, Effort, Speed and Remove; or the Trigger's summary. Nothing else shows.
 */
export function WorkflowDrawer(props: WorkflowDrawerProps) {
  const { workflow, entity } = props;
  const step = entity === null || entity.kind === 'trigger' ? undefined : workflow.steps.find((each) => each.step_name === entity.step);
  const open = entity !== null && (entity.kind === 'trigger' || (step !== undefined && (entity.kind !== 'model' || step.models[entity.slot] !== undefined)));
  // the closing drawer keeps showing the item it showed, though the selection is already gone
  return <ExitPresence value={open ? entity : null}>{(shown) => <EntityDrawer {...props} entity={shown} />}</ExitPresence>;
}

function EntityDrawer({ workflow, entity, providers, projectId, onChange, onRemove, onMove, onRenamed, onClose, undo }: WorkflowDrawerProps & { readonly entity: WorkflowEntity }) {
  const step = entity.kind === 'trigger' ? undefined : workflow.steps.find((each) => each.step_name === entity.step);
  return (
    <Sheet open onOpenChange={(next) => !next && onClose()} kind="form" title={titleOf(workflow, entity, providers)}>
      <div className="flex flex-col gap-4 p-4">
        {entity.kind === 'trigger' ? (
          <p className="text-sm text-muted-foreground">{TRIGGER[workflow.kind].summary}</p>
        ) : (
          step !== undefined && <EntityBody key={keyOf(entity)} workflow={workflow} entity={entity} step={step} providers={providers} projectId={projectId} onChange={onChange} onRemove={onRemove} onMove={onMove} onRenamed={onRenamed} />
        )}
        {undo}
      </div>
    </Sheet>
  );
}

type StepEntity = Exclude<WorkflowEntity, { readonly kind: 'trigger' }>;

/** One key per canvas item, so switching items remounts the body and none of its state carries over. */
const keyOf = (entity: StepEntity): string => (entity.kind === 'model' ? `model:${entity.step}:${entity.slot}` : `${entity.kind}:${entity.step}`);

/** The body for a step or model slot entity: only that entity's controls. */
function EntityBody({ workflow, entity, step, providers, projectId, onChange, onRemove, onMove, onRenamed }: Omit<WorkflowDrawerProps, 'entity' | 'onClose' | 'undo'> & { readonly entity: StepEntity; readonly step: WorkflowStep }) {
  const edit = (change: Partial<WorkflowStep>) => onChange(editStep(workflow, step.step_name, merge(change)));
  switch (entity.kind) {
    case 'step': return <StepBody workflow={workflow} step={step} providers={providers} projectId={projectId} onChange={onChange} onRemove={() => onRemove(entity)} onMove={onMove} onRenamed={onRenamed} />;
    case 'model': return <ModelBody step={step} slot={entity.slot} providers={providers} onChange={(models) => edit({ models })} onRemove={() => onRemove(entity)} />;
  }
}

const minutesOf = (ms: number | null): string => (ms === null ? '' : String(ms / MINUTE));
/** A whole number at least `min`, else undefined (refused). */
const wholeAtLeast = (text: string, min: number): number | undefined => (/^\d+$/.test(text) && Number(text) >= min ? Number(text) : undefined);

interface StepBodyProps {
  readonly workflow: WorkflowDefinition;
  readonly step: WorkflowStep;
  readonly providers: readonly Provider[];
  readonly projectId?: string | undefined;
  readonly onChange: (workflow: WorkflowDefinition) => void;
  readonly onRemove: () => void;
  readonly onMove: WorkflowDrawerProps['onMove'];
  readonly onRenamed: WorkflowDrawerProps['onRenamed'];
}

/** A step: its name and place on the spine, its output and brief, its fallback models (model steps only; an adapter step has none of the three), its limits, Enabled and Remove. */
function StepBody({ workflow, step, providers, projectId, onChange, onRemove, onMove, onRenamed }: StepBodyProps) {
  const edit = (change: Partial<WorkflowStep>) => onChange(editStep(workflow, step.step_name, (each) => settled(merge(change)(each), workflow)));
  return (
    <>
      <NameField
        name={step.step_name} problem={(text) => stepNameProblem(workflow, step.step_name, text)}
        onCommit={(text) => (onChange(renameWorkflowStep(workflow, step.step_name, text)), onRenamed(stepSlug(text)))}
      />
      <MoveRow workflow={workflow} step={step.step_name} onMove={onMove} />
      {isModelStepType(step.step_type) && (
        <>
          <OutputField step={step} workflow={workflow} onChange={(output) => edit({ output })} />
          <BriefField brief={step.brief} defaultOpen={workflow.kind === 'thinking' && step.step_type === 'agent'} onChange={(brief) => onChange(editStep(workflow, step.step_name, (each) => withBrief(each, brief)))} />
          <Section title="Models">
            <SortableModelList
              slots={step.models} providers={providers}
              onMove={(from, to) => onChange(reorderStepModels(workflow, step.step_name, from, to))}
              onChange={(models) => edit({ models })}
            />
          </Section>
          {fansOut(step, workflow) && (
            <ParallelModelsRow width={step.parallelModels ?? 1} onChange={(width) => onChange(editStep(workflow, step.step_name, (each) => withParallelModels(each, width)))} />
          )}
        </>
      )}
      {step.step_type === 'merge' && <CheckBeforeMergeRow checking={step.checkBeforeMerge !== false} onChange={(checkBeforeMerge) => edit({ checkBeforeMerge })} />}
      {(isChecksStep(step) || (step.step_type === 'merge' && step.checkBeforeMerge !== false)) && (
        <CheckPicker
          checkNames={step.checkNames} projectId={projectId}
          onChange={(checkNames) => onChange(editStep(workflow, step.step_name, (each) => withCheckNames(each, checkNames)))}
        />
      )}
      <Collapsible className="flex flex-col gap-2 border-t border-hairline pt-4">
        <FoldTrigger title="Limits" summary={`${step.max_retries} ${step.max_retries === 1 ? 'retry' : 'retries'} · ${stepLimits(step)}`} />
        <CollapsibleContent className="grid grid-cols-3 gap-2">
          <Field label="Max retries" min={0} value={String(step.max_retries)} parse={(text) => wholeAtLeast(text, 0)} onCommit={(value) => edit({ max_retries: value ?? 0 })} />
          <Field label="Time limit (min)" min={1} value={minutesOf(step.timeout_ms)} placeholder="No limit" parse={parseLimitMinutes} onCommit={(timeout_ms) => edit({ timeout_ms })} />
          <Field label="Idle limit (min)" min={1} value={minutesOf(step.idle_timeout_ms)} placeholder="No limit" parse={parseLimitMinutes} onCommit={(idle_timeout_ms) => edit({ idle_timeout_ms })} />
          {step.step_type === 'merge' && <p className="col-span-3 text-xs text-muted-foreground">Project tests count toward the merge step’s time limit. If it runs out of time, the slice pauses for you instead of retrying.</p>}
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
      <Icon name="chevron-down" size={14} className="transition-transform group-data-[state=open]/fold:rotate-180" />
    </CollapsibleTrigger>
  );
}

/** What a step with a single allowed output says about it, which its select is locked to. */
const LOCKED_HINT: Readonly<Partial<Record<StepOutputKind, string>>> = {
  verdict: 'Review steps always return a verdict.',
  code: 'Repair steps always commit code.',
};

/**
 * What a model step leaves behind, offering only what its workflow can run (`allowedStepOutputs`, the rule validation
 * reads too). A step with one allowed output (a review's verdict, a repair's code) is locked to it. An unset output
 * is whatever the step type implies, shown as the placeholder.
 */
function OutputField({ step, workflow, onChange }: { readonly step: WorkflowStep; readonly workflow: WorkflowDefinition; readonly onChange: (output: StepOutputKind) => void }) {
  const id = useId();
  const allowed = allowedStepOutputs(workflow.kind, step.step_type, workflow.usesWorktree);
  const locked = allowed.length === 1 ? allowed[0] : undefined;
  const value = locked ?? step.output;
  const hint = locked !== undefined ? LOCKED_HINT[locked]
    : workflow.kind === 'thinking' ? 'The next step reads this as its input.'
      : value === undefined ? 'What the step leaves follows from its type.' : STEP_OUTPUT[value].description;
  return (
    <div className="flex flex-col gap-1.5 border-t border-hairline pt-4">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">Output</label>
      <Select value={value} disabled={locked !== undefined} onValueChange={(next) => onChange(next as StepOutputKind)}>
        <SelectTrigger id={id} className="w-full"><SelectValue placeholder="Step default" /></SelectTrigger>
        <SelectContent>
          {STEP_OUTPUT_KINDS.filter((output) => allowed.includes(output)).map((output) => (
            <SelectItem key={output} value={output}>
              <Icon name={STEP_OUTPUT[output].icon} size={16} className="text-muted-foreground" />{STEP_OUTPUT[output].label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

/**
 * A step's name, as the engine and Lead know it. The text is checked as it is typed and saved (as its slug) on blur or
 * Enter only when valid; the body remounts on the new name, so a rename never closes the drawer.
 */
function NameField({ name, problem, onCommit }: { readonly name: string; readonly problem: (text: string) => string | null; readonly onCommit: (text: string) => void }) {
  const id = useId();
  const errorId = useId();
  const [text, setText] = useState(name);
  const error = problem(text);
  const commit = () => {
    if (text === name) return;
    if (error === null && stepSlug(text) !== name) onCommit(text);
    else setText(name);
  };
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">Step name</label>
      <Input
        id={id} value={text} aria-invalid={error !== null} aria-describedby={error === null ? undefined : errorId} className="h-8 text-base md:text-xs"
        onChange={(event) => setText(event.currentTarget.value)} onBlur={commit} onKeyDown={(event) => event.key === 'Enter' && event.currentTarget.blur()}
      />
      {error !== null && <p id={errorId} role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** Move earlier / Move later: each disabled where the spine has no neighbour that way (and always for Repair, which sits below it). */
function MoveRow({ workflow, step, onMove }: { readonly workflow: WorkflowDefinition; readonly step: string; readonly onMove: WorkflowDrawerProps['onMove'] }) {
  const can = (direction: 'earlier' | 'later') => moveWorkflowStep(workflow, step, direction) !== workflow;
  return (
    <div className="flex gap-2">
      <Button icon="arrow-left" disabled={!can('earlier')} onClick={() => onMove(step, 'earlier')}>Move earlier</Button>
      <Button iconRight="arrow-right" disabled={!can('later')} onClick={() => onMove(step, 'later')}>Move later</Button>
    </div>
  );
}

const count = (n: number): string => n.toLocaleString('en-US');

/**
 * A model step's playbook brief, folded behind a two-line peek (open from the start on a Thinking playbook's AI step, where it is the step's job). Every keystroke commits (a blank brief commits as
 * none); one over the limit is committed too, so the screen's problems block Save while the field says why.
 */
function BriefField({ brief, defaultOpen, onChange }: { readonly brief: string | undefined; readonly defaultOpen: boolean; readonly onChange: (brief: string | undefined) => void }) {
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
    <Collapsible defaultOpen={over || defaultOpen} className="group/brief flex flex-col gap-2 border-t border-hairline pt-4">
      <FoldTrigger title="Step brief" icon={<Icon name="scroll-text" size={14} />} summary={brief === undefined ? 'none' : `${count(brief.length)} chars`} />
      {brief !== undefined && <p data-slot="brief-peek" className="line-clamp-2 text-xs text-muted-foreground italic group-data-[state=open]/brief:hidden">{brief}</p>}
      <CollapsibleContent className="flex flex-col gap-1.5">
        <Textarea
          id={id} aria-label="Step brief" aria-describedby={hintId} aria-invalid={over} rows={6} value={text}
          placeholder="Optional. What this step should focus on, for this step only."
          className="max-h-64 text-base md:text-xs" onChange={(event) => change(event.currentTarget.value)}
        />
        <div id={hintId} className="flex justify-between gap-2 text-[11px] text-muted-foreground">
          <span>Applies to this step only.</span>
          <span className={cn('shrink-0 tabular-nums', over && 'text-destructive')}>{count(text.length)} / {count(STEP_BRIEF_MAX_CHARS)}</span>
        </div>
        {over && <p role="alert" className="text-xs text-destructive">Keep the brief under {count(STEP_BRIEF_MAX_CHARS)} characters.</p>}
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

const Section = ({ title, children }: { readonly title: string; readonly children: ReactNode }) => (
  <section className="flex flex-col gap-2 border-t border-hairline pt-4">
    <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
    {children}
  </section>
);

interface FieldProps {
  readonly placeholder?: string;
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
function Field({ label, placeholder, min, value, parse, onCommit }: FieldProps) {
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
        id={id} type="number" placeholder={placeholder} min={min} step={1} inputMode="numeric" value={text} className="h-8 text-base md:text-xs"
        onChange={(event) => change(event.currentTarget)} onBlur={(event) => blur(event.currentTarget)}
      />
    </div>
  );
}

const PARALLEL_OPTIONS = [{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3' }] as const;

/** How many of a step's top models run at once, in the order listed; their results are combined. */
function ParallelModelsRow({ width, onChange }: { readonly width: 1 | 2 | 3; readonly onChange: (width: 1 | 2 | 3) => void }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm">Parallel models</span>
        <SegmentedControl size="sm" aria-label="Parallel models" items={PARALLEL_OPTIONS} value={String(width)} onValueChange={(next) => onChange(next === '3' ? 3 : next === '2' ? 2 : 1)} />
      </div>
      <p className="text-xs text-muted-foreground">
        {width === 1 ? 'One model runs; the next only steps in if it fails.' : `The top ${width} models run at once and their results are combined.`} Each model is billed separately, and an interrupted round runs again.
      </p>
    </div>
  );
}

function CheckBeforeMergeRow({ checking, onChange }: { readonly checking: boolean; readonly onChange: (checkBeforeMerge: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5 border-t border-hairline pt-4">
      <div className="flex items-center justify-between gap-2">
        <div id={`${id}-label`} className="flex flex-col">
          <label htmlFor={id} className="text-sm">Check before merge</label>
          <span className="text-xs text-muted-foreground">Project test commands only</span>
        </div>
        <Switch id={id} aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} checked={checking} onCheckedChange={onChange} />
      </div>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">When enabled, Relay runs these commands on the code to be merged and tries to repair failures. Code guardrails always run.</p>
    </div>
  );
}

function EnabledRow({ enabled, onChange }: { readonly enabled: boolean; readonly onChange: (enabled: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-center justify-between gap-2 border-t border-hairline pt-4">
      <label htmlFor={id} className="text-sm">Enabled</label>
      <Switch id={id} checked={enabled} onCheckedChange={onChange} />
    </div>
  );
}

const RemoveButton = ({ label, onClick }: { readonly label: string; readonly onClick: () => void }) => (
  <Button variant="danger" icon="trash-2" className="w-fit" onClick={onClick}>{label}</Button>
);
