import type { WorkflowDefinition, WorkflowStep } from '@relay-v3/contract';
import { Handle, Position, type Node, type NodeHandle, type NodeProps } from '@xyflow/react';
import { createContext, memo, useContext, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip';
import type { Provider } from '../ModelPicker';
import { Badge } from '../relay/Badge';
import { BrandIcon } from '../relay/BrandIcon';
import { Button } from '../relay/Button';
import { Icon, type IconName } from '../relay/Icon';
import { Switch } from '../relay/Form';
import { IconTile } from '../relay/Panel';
import { WorkTypeLabel, workTypeFromSlug } from '../relay/Status';
import { formatEffortName } from '../relay/StepRunner';
import { slotLabels } from './SortableModelList';
import { shownOutput, STEP_OUTPUT } from './step-output';
import { stepLimits, type layoutWorkflow, type stepPalette } from './workflow-model';

/**
 * The Workflows canvas's custom nodes. Each node draws one entity of the laid-out workflow; a click on it only tells
 * the screen which entity was chosen (the screen opens that entity's drawer), and its trash only asks the screen to
 * remove it. Nothing here edits the workflow or opens a popup of its own.
 */

type LayoutNode = ReturnType<typeof layoutWorkflow>['nodes'][number];
export type PaletteId = ReturnType<typeof stepPalette>[number]['id'];

/** What a click, a trash or a `+` names: one laid-out node by its id and kind, and the step (and model slot) it is. */
export interface CanvasEntity {
  readonly id: string;
  readonly kind: LayoutNode['kind'];
  readonly step?: string | undefined;
  readonly slot?: number | undefined;
}

/** What the canvas asks of the screen. Shared through context so nodes and edges stay plain renderers of their data. */
interface CanvasActions {
  readonly select: (entity: CanvasEntity) => void;
  readonly remove: (entity: CanvasEntity) => void;
  readonly toggle: (step: string, enabled: boolean) => void;
  readonly insert: (id: PaletteId, at: number) => void;
  /** The palette for this workflow: the one availability rule the `+` menus share with the left panel. */
  readonly palette: ReturnType<typeof stepPalette>;
  /** The subscriptions, so a model circle reads its model and logo as they advertise them. */
  readonly providers: readonly Provider[];
}

export const CanvasActionsContext = createContext<CanvasActions | null>(null);

export function useCanvasActions(): CanvasActions {
  const actions = useContext(CanvasActionsContext);
  if (actions === null) throw new Error('Workflow canvas nodes render only inside WorkflowCanvas');
  return actions;
}

export interface CanvasNodeData extends Record<string, unknown> {
  readonly entity: CanvasEntity;
  readonly workflowKind: WorkflowDefinition['kind'];
  /** The workflow's slug, which names its work type on the Trigger. */
  readonly workflowSlug: string;
  readonly step?: WorkflowStep | undefined;
  readonly label?: string | undefined;
  readonly dashed: boolean;
  /** A step the owner may switch on and off from the canvas. */
  readonly optional: boolean;
  /** Where a step dropped onto this node is inserted (an index in `steps`). */
  readonly insertAfter?: number | undefined;
}

type CanvasNode = Node<CanvasNodeData>;
type CanvasNodeProps = NodeProps<CanvasNode>;

// ── Handles ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** A connection point: `look` is how it is drawn (a spine port dot, a sub-node diamond, or nothing: a routing point only). */
interface HandleSpec {
  readonly id: string;
  readonly type: 'source' | 'target';
  readonly position: Position;
  /** Along a top or bottom side, as a fraction of the width. */
  readonly at?: number;
  readonly look?: 'dot' | 'diamond';
}

const IN: HandleSpec = { id: 'in', type: 'target', position: Position.Left, look: 'dot' };
const OUT: HandleSpec = { id: 'out', type: 'source', position: Position.Right, look: 'dot' };
// Repair's loop leaves and re-enters at distinct points, so `fails` and `re-test` never share a path or a label spot.
const LOOP_OUT: HandleSpec = { id: 'loop-out', type: 'source', position: Position.Bottom, at: 0.7 };
const LOOP_IN: HandleSpec = { id: 'loop-in', type: 'target', position: Position.Bottom, at: 0.35 };
const TOP_IN: HandleSpec = { id: 'top-in', type: 'target', position: Position.Top, at: 0.5 };
const TOP_OUT: HandleSpec = { id: 'top-out', type: 'source', position: Position.Top, at: 0.15 };
const STEP_HANDLES = [IN, OUT, LOOP_OUT, LOOP_IN, TOP_IN, TOP_OUT];

const HANDLES = {
  trigger: [OUT, LOOP_OUT, LOOP_IN],
  agentStep: [
    ...STEP_HANDLES,
    { id: 'model', type: 'source', position: Position.Bottom, at: 0.5, look: 'diamond' },
  ],
  adapterStep: STEP_HANDLES,
  subNode: [TOP_IN],
  escalation: [IN, TOP_IN],
  anchor: [{ id: 'in', type: 'target', position: Position.Left }],
} as const satisfies Record<string, readonly HandleSpec[]>;

export type CanvasNodeType = keyof typeof HANDLES;

const handlePoint = ({ position, at = 0.5 }: HandleSpec, width: number, height: number): { x: number; y: number } => {
  if (position === Position.Left) return { x: 0, y: height / 2 };
  if (position === Position.Right) return { x: width, y: height / 2 };
  return { x: width * at, y: position === Position.Top ? 0 : height };
};

/** A node type's handles at their places on a `width` × `height` node: declared up front, so edges draw before anything is measured. */
export function declaredHandles(type: CanvasNodeType, width: number, height: number): NodeHandle[] {
  return HANDLES[type].map((spec) => ({ id: spec.id, type: spec.type, position: spec.position, ...handlePoint(spec, width, height) }));
}

/** The same handles in the DOM. The canvas never connects by drag, so none is connectable. */
function NodeHandles({ type }: { readonly type: CanvasNodeType }) {
  return HANDLES[type].map((spec: HandleSpec) => (
    <Handle
      key={spec.id}
      id={spec.id}
      type={spec.type}
      position={spec.position}
      isConnectable={false}
      // Inline, because React Flow's own `@layer xyflow` comes after Tailwind's layers and would win over a utility class.
      style={{ minWidth: 0, minHeight: 0, ...(spec.at === undefined ? {} : { left: `${spec.at * 100}%` }) }}
      className={cn('border-0', spec.look === undefined ? 'size-px opacity-0' : 'size-2')}
    >
      {spec.look === 'dot' && <span className="block size-2 rounded-full bg-muted-foreground" />}
      {spec.look === 'diamond' && <span className="block size-2 rotate-45 bg-muted-foreground" />}
    </Handle>
  ));
}

// ── Shared pieces ───────────────────────────────────────────────────────────────────────────────────────────────

/** The box every node draws: a fixed 1.5px border, so selecting it adds only colour and a ring and nothing moves. */
const BOX = 'flex size-full items-center border-[1.5px] border-input bg-card text-foreground outline-none hover:border-muted-foreground focus-visible:border-primary';
const SELECTED = 'border-primary ring-[3px] ring-primary/22 hover:border-primary';
const DASHED = 'border-dashed opacity-60';

/** The one way a node is chosen: a button over the whole box naming the entity. */
function SelectBox({ data, selected, label, className, children }: {
  readonly data: CanvasNodeData; readonly selected: boolean; readonly label: string; readonly className: string; readonly children: ReactNode;
}) {
  const { select } = useCanvasActions();
  return (
    <button type="button" aria-label={label} aria-pressed={selected} onClick={() => select(data.entity)} className={cn(BOX, className, data.dashed && DASHED, selected && SELECTED)}>
      {children}
    </button>
  );
}

/** The trash at a box's top-right corner: shown while the node is hovered or holds focus. */
function DeleteButton({ entity, label, hint }: { readonly entity: CanvasEntity; readonly label: string; readonly hint: string }) {
  const { remove } = useCanvasActions();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="sm"
          aria-label={label}
          onClick={() => remove(entity)}
          className="nodrag absolute -top-2.5 -right-2.5 z-10 size-[22px] rounded-full p-0 bg-popover text-muted-foreground opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:text-destructive focus-visible:opacity-100"
        >
          <Icon name="trash-2" size={12} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{hint}</TooltipContent>
    </Tooltip>
  );
}

/** The optional-step switch at a card's top-left edge, clear of the trash. */
function StepSwitch({ step, title }: { readonly step: WorkflowStep; readonly title: string }) {
  const { toggle } = useCanvasActions();
  return (
    <span className="nodrag absolute -top-2 -left-3 z-10">
      <Switch checked={step.enabled} aria-label={`Enable ${title}`} onCheckedChange={(enabled) => toggle(step.step_name, enabled)} />
    </span>
  );
}

/** Text below a node: its title and a caption. */
function Under({ title, caption, mono = false }: { readonly title: string; readonly caption: ReactNode; readonly mono?: boolean }) {
  return (
    <span className="pointer-events-none absolute top-full left-1/2 mt-1.5 flex w-28 -translate-x-1/2 flex-col items-center text-center leading-tight">
      <b className="w-full truncate text-xs font-semibold text-foreground">{title}</b>
      <small className={cn('flex w-full justify-center truncate text-[11px] text-muted-foreground', mono && 'font-mono')}>{caption}</small>
    </span>
  );
}

const insertProps = (data: CanvasNodeData) => (data.insertAfter === undefined ? {} : { 'data-insert-at': data.insertAfter });

// ── Nodes ───────────────────────────────────────────────────────────────────────────────────────────────────────

const TRIGGER: Readonly<Record<WorkflowDefinition['kind'], { readonly label: string; readonly icon: IconName }>> = {
  delivery: { label: 'Slice ready', icon: 'package' },
  thinking: { label: 'Task requested', icon: 'lightbulb' },
  release: { label: 'Release prepared', icon: 'rocket' },
};

/** The start of every workflow: never deleted, never optional. It names the workflow's own work type under the event. */
export const TriggerNode = memo(function TriggerNode({ data, selected }: CanvasNodeProps) {
  const { label, icon } = TRIGGER[data.workflowKind];
  return (
    <div className="group relative size-full" {...insertProps(data)}>
      <SelectBox data={data} selected={selected} label={`Trigger: ${label}`} className="justify-center rounded-lg">
        <Icon name={icon} size={20} className="text-muted-foreground" />
      </SelectBox>
      <Icon name="zap" size={14} className="pointer-events-none absolute -top-1.5 -left-1.5 fill-primary text-primary" />
      <Under title={label} caption={<WorkTypeLabel type={workTypeFromSlug(data.workflowSlug)} />} />
      <NodeHandles type="trigger" />
    </div>
  );
});

const STEP_ICON: Readonly<Record<WorkflowStep['step_type'], IconName>> = { agent: 'bot', review: 'eye', repair: 'wrench', command: 'terminal', gate: 'hand', merge: 'git-merge' };

/** An adapter's own icon where it has one (a check, the release gate, publishing), else its step type's. */
const ADAPTER_ICON: Readonly<Record<string, IconName>> = { 'project-check': 'flask-conical', 'release-gate': 'shield', 'release-publish': 'rocket' };

const stepIcon = (step: WorkflowStep): IconName => ADAPTER_ICON[step.adapter ?? ''] ?? STEP_ICON[step.step_type];

/** The meta pills on an AI step's card: retries, time limit, a brief cue, and "no model" while an active step has none. */
function StepMeta({ step }: { readonly step: WorkflowStep }) {
  return (
    <span className="flex items-center gap-1 text-[10px] text-muted-foreground tabular-nums">
      <span>{step.max_retries} {step.max_retries === 1 ? 'retry' : 'retries'}</span>
      <span>{stepLimits(step)}</span>
      {step.parallelModels !== undefined && step.parallelModels > 1 && (
        <Badge variant="outline" title={`${step.parallelModels} parallel models`} className="h-4 rounded-full px-1 text-[10px] leading-none">{step.parallelModels}×</Badge>
      )}
      {step.brief !== undefined && <span role="img" aria-label="Has a step brief"><Icon name="scroll-text" size={12} /></span>}
      {step.enabled && step.models.length === 0 && <span className="text-warning">no model</span>}
    </span>
  );
}

/** A step's typed output as a calm outline pill: a primary icon, a neutral label; nothing when it names none. */
function OutputBadge({ step }: { readonly step: WorkflowStep }) {
  const output = shownOutput(step);
  if (output === undefined || STEP_OUTPUT[output].short === null) return null;
  const { short, icon } = STEP_OUTPUT[output];
  return (
    <Badge variant="outline" data-output={output} className="rounded-full">
      <Icon name={icon} size={12} className="text-primary" />{short}
    </Badge>
  );
}

/** Each step node's data carries its step; a missing one is a wiring fault, not a state to draw. */
const stepOf = (data: CanvasNodeData): WorkflowStep => {
  if (data.step === undefined) throw new Error(`Node ${data.entity.id} has no step`);
  return data.step;
};

/** An AI step (agent, review, repair): a card with its Model diamond below. */
export const AgentStepNode = memo(function AgentStepNode({ data, selected }: CanvasNodeProps) {
  const step = stepOf(data);
  const title = data.label ?? step.step_name;
  const glyph = stepIcon(step);
  return (
    <div className="group relative size-full" {...insertProps(data)}>
      <SelectBox data={data} selected={selected} label={`Step ${title}`} className="gap-2.5 rounded-lg px-3 text-left">
        <IconTile icon={glyph} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <b className="truncate text-sm font-semibold">{title}</b>
            <OutputBadge step={step} />
          </span>
          <StepMeta step={step} />
          {step.brief !== undefined && <i className="truncate text-[11px] text-muted-foreground">{step.brief.split('\n', 1)[0]}</i>}
        </span>
      </SelectBox>
      {data.optional && <StepSwitch step={step} title={title} />}
      <DeleteButton entity={data.entity} label={`Delete ${title}`} hint="Delete step" />
      <span aria-hidden="true" className="pointer-events-none absolute top-full left-1/2 mt-2 -translate-x-1/2 text-[10px] text-muted-foreground">Model<i className="text-warning">*</i></span>
      <NodeHandles type="agentStep" />
    </div>
  );
});

/** The merge step's label: "Check & merge" while its checks run, "Merge" with a neutral "Checks off" chip when they do not. */
function MergeUnder({ step, title }: { readonly step: WorkflowStep; readonly title: string }) {
  const checking = step.checkBeforeMerge !== false;
  return (
    <Under
      title={checking ? 'Check & merge' : title === step.step_name ? 'Merge' : title}
      caption={checking
        ? step.adapter ?? step.step_type
        : <Badge variant="outline" className="h-4 rounded-full px-1.5 text-[10px] leading-none"><Icon name="flask-conical-off" size={12} />Checks off</Badge>}
      mono={checking}
    />
  );
}

/** The flask in a checking merge step's top-right corner; it gives that corner to the trash while the node is hovered or focused. */
function ChecksOnBadge() {
  return (
    <span
      role="img"
      aria-label="Checks on"
      title="Checks on"
      className="pointer-events-none absolute -top-2 -right-2 grid size-5 place-items-center rounded-full border border-raised-edge bg-sidebar-accent text-foreground group-focus-within:opacity-0 group-hover:opacity-0"
    >
      <Icon name="flask-conical" size={12} />
    </span>
  );
}

/** A check, gate, merge or publish step: a rounded square, its title and adapter below. */
export const AdapterStepNode = memo(function AdapterStepNode({ data, selected }: CanvasNodeProps) {
  const step = stepOf(data);
  const title = data.label ?? step.step_name;
  const glyph = stepIcon(step);
  return (
    <div className="group relative size-full" {...insertProps(data)}>
      <SelectBox data={data} selected={selected} label={`Step ${title}`} className="justify-center rounded-lg">
        <Icon name={glyph} size={20} className="text-muted-foreground" />
      </SelectBox>
      {data.optional && <StepSwitch step={step} title={title} />}
      {step.step_type === 'merge' && step.checkBeforeMerge !== false && <ChecksOnBadge />}
      <DeleteButton entity={data.entity} label={`Delete ${title}`} hint="Delete step" />
      {step.step_type === 'merge' ? <MergeUnder step={step} title={title} /> : <Under title={title} caption={step.adapter ?? step.step_type} mono />}
      <NodeHandles type="adapterStep" />
    </div>
  );
});

const CIRCLE = 'justify-center rounded-full';

/** One model slot: its model family's logo and its name as the subscription advertises them, its rank when the step has fallbacks, and a trash. */
function ModelCircle({ data, selected, step }: { readonly data: CanvasNodeData; readonly selected: boolean; readonly step: WorkflowStep }) {
  const { providers } = useCanvasActions();
  const slot = data.entity.slot ?? 0;
  const model = step.models[slot];
  const labels = model === undefined ? undefined : slotLabels(providers, model);
  const name = labels?.model ?? 'model';
  return (
    <>
      <SelectBox data={data} selected={selected} label={`Model ${slot + 1}: ${name}`} className={CIRCLE}>
        <BrandIcon name={labels?.logo ?? 'acp'} size={20} />
      </SelectBox>
      {step.models.length > 1 && (
        <Badge className={cn('pointer-events-none absolute -top-1 -left-1 size-[18px] justify-center rounded-full p-0', slot === 0 && 'bg-primary text-primary-foreground')}>{slot + 1}</Badge>
      )}
      <DeleteButton entity={data.entity} label={`Remove ${name} from ${step.step_name}`} hint="Remove model" />
      <Under title={name} caption={formatEffortName(model?.effort ?? 'default')} />
    </>
  );
}

/** The sub-nodes hanging under an AI step: a model slot, the amber "Pick model" when it has none, */
export const SubNodeCircle = memo(function SubNodeCircle({ data, selected }: CanvasNodeProps) {
  const step = stepOf(data);
  return (
    <div className="group relative size-full">
      {data.entity.kind === 'model' && <ModelCircle data={data} selected={selected} step={step} />}
      {data.entity.kind === 'pick' && (
        <>
          <SelectBox data={data} selected={selected} label={`Pick a model for ${step.step_name}`} className={cn(CIRCLE, 'border-dashed border-warning/70 text-warning hover:border-warning')}>
            <Icon name="plus" size={20} />
          </SelectBox>
          <Under title="Pick model" caption={step.enabled ? 'required' : 'step disabled'} />
        </>
      )}
      <NodeHandles type="subNode" />
    </div>
  );
});

/**
 * Where a failure goes once Repair is spent (or straight away under Pause for owner). Only a label: the header's
 * On failure select is what changes it, so it is no button and a click on it neither selects nor closes anything.
 */
export const EscalationPillNode = memo(function EscalationPillNode({ data }: CanvasNodeProps) {
  return (
    <div className="relative size-full">
      <div data-slot="escalation-pill" className="flex size-full items-center justify-center gap-1.5 rounded-full border-[1.5px] border-input bg-card px-3 text-xs text-foreground">
        <Icon name="hand" size={14} className="text-primary" />
        <span className="truncate"><span className="sr-only">On failure: </span>{data.label}</span>
      </div>
      <NodeHandles type="escalation" />
    </div>
  );
});

/** The trailing stub's end: an empty point the stub edge draws its `+` on. */
export const AnchorNode = memo(function AnchorNode() {
  return <NodeHandles type="anchor" />;
});
