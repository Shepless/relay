import { BaseEdge, EdgeLabelRenderer, getBezierPath, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react';
import type { StepOutputKind } from '@relay-v3/contract';
import type { CSSProperties, ReactNode } from 'react';
import { Button } from '../../ui/button';
import { cn } from '../../ui/cn';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '../../ui/dropdown-menu';
import { Badge } from '../relay/Badge';
import { Icon } from '../relay/Icon';
import { STEP_OUTPUT } from './step-output';
import type { layoutWorkflow } from './workflow-model';
import { useCanvasActions, type PaletteId } from './WorkflowNodes';

/**
 * The Workflows canvas's custom edges: the spine with its `+` add-step menus, the dashed connectors to an AI step's
 * sub-nodes, and Repair's failure loop. Colours come from the theme tokens; arrowheads from `EdgeMarkers`.
 */

type EdgeKind = ReturnType<typeof layoutWorkflow>['edges'][number]['kind'];

export interface CanvasEdgeData extends Record<string, unknown> {
  readonly kind: EdgeKind;
  readonly label?: string | undefined;
  /** Drawn dashed: into or out of a disabled step. */
  readonly dashed: boolean;
  /** Where this edge's `+` inserts a step. */
  readonly insertAt?: number | undefined;
  /** The step a sub-node connector belongs to. */
  readonly step?: string | undefined;
  /** This connector carries the step's small `+` that adds another model. */
  readonly addModel: boolean;
  /** The stub of a Trigger-only workflow: its `+` is the large "Add first step". */
  readonly first: boolean;
  /** On a thinking workflow's spine: the typed output its source step hands the next one. */
  readonly handoff?: StepOutputKind | undefined;
}

type CanvasEdgeProps = EdgeProps<Edge<CanvasEdgeData>>;

// ── Markers and strokes ─────────────────────────────────────────────────────────────────────────────────────────

const TONES = { muted: 'var(--muted-foreground)', destructive: 'var(--destructive)', success: 'var(--success)', warning: 'var(--warning)' } as const;
type Tone = keyof typeof TONES;

const markerUrl = (tone: Tone): string => `url(#wf-arrow-${tone})`;
const mix = (tone: Tone, percent: number): string => `color-mix(in oklab, ${TONES[tone]} ${percent}%, transparent)`;

/** The arrowheads every canvas edge points with, one per tone; render once inside the canvas. */
export function EdgeMarkers() {
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute size-0">
      <defs>
        {(Object.keys(TONES) as Tone[]).map((tone) => (
          <marker key={tone} id={`wf-arrow-${tone}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" style={{ fill: TONES[tone] }} />
          </marker>
        ))}
      </defs>
    </svg>
  );
}

/** Something drawn on an edge at a flow point: centred there, and clickable while the pane pans and zooms. */
function OnEdge({ x, y, children }: { readonly x: number; readonly y: number; readonly children: ReactNode }) {
  return (
    <div className="nodrag nopan absolute" style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)`, pointerEvents: 'all' }}>
      {children}
    </div>
  );
}

// ── Spine ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** A `+` that opens the step menu: every card the palette shows, each dimmed with its reason when it can't be added. */
function AddStepMenu({ at, label, large }: { readonly at: number; readonly label: string; readonly large: boolean }) {
  const { palette, insert } = useCanvasActions();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant={large ? 'default' : 'outline'}
          aria-label={label}
          data-insert-at={at}
          className={cn('rounded-full', large ? 'size-7' : 'size-[18px] bg-background text-muted-foreground hover:text-foreground [&_svg]:size-3')}
        >
          <Icon name="plus" size={large ? 16 : 12} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-56">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Add a step</DropdownMenuLabel>
        <DropdownMenuRadioGroup value="" onValueChange={(id) => insert(id as PaletteId, at)}>
          {palette.map((card) => (
            <DropdownMenuRadioItem key={card.id} value={card.id} disabled={card.disabledReason !== null} className="flex-col items-start gap-0">
              <span>{STEP_TITLE[card.id]}</span>
              {card.disabledReason !== null && <small className="text-[11px] text-muted-foreground">{card.disabledReason}</small>}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const STEP_TITLE: Readonly<Record<PaletteId, string>> = {
  agent: 'Agent step', review: 'Review', repair: 'Repair', check: 'Test / Check', gate: 'Human gate', merge: 'Merge', release_gate: 'Release gate', publish: 'Publish',
};

const SPINE: CSSProperties = { stroke: TONES.muted, strokeWidth: 1.6 };
const SPINE_DASHED: CSSProperties = { ...SPINE, strokeDasharray: '6 5', opacity: 0.5 };

/** One link of the spine with a `+` at its middle; the trailing stub instead ends in its `+` (the large "Add first step" on a Trigger-only canvas). */
export function SpineEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: CanvasEdgeProps) {
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const stub = data?.kind === 'stub';
  const first = data?.first === true;
  // A link's `+` sits at its middle; the stub's in the middle of the layout's 28px add box it ends at.
  const plus = stub ? { x: targetX + 14, y: targetY, label: first ? 'Add first step' : 'Add a step at the end' } : { x: labelX, y: labelY, label: 'Add a step here' };
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={14} style={data?.dashed === true ? SPINE_DASHED : SPINE} markerEnd={stub ? '' : markerUrl('muted')} />
      <EdgeLabelRenderer>
        <OnEdge x={plus.x} y={plus.y}>
          <AddStepMenu at={data?.insertAt ?? 0} large={first} label={plus.label} />
        </OnEdge>
        {first && <FirstStepHint x={plus.x} y={plus.y} />}
        <HandoffPill data={data} x={labelX} y={labelY} />
      </EdgeLabelRenderer>
    </>
  );
}

/** What a playbook step hands the next one, e.g. `Report →`, just above the link's `+`; nothing without a typed output. */
function HandoffPill({ data, x, y }: { readonly data: CanvasEdgeData | undefined; readonly x: number; readonly y: number }) {
  const output = data?.handoff;
  if (output === undefined || STEP_OUTPUT[output].short === null) return null;
  const { short, icon: OutputIcon } = STEP_OUTPUT[output];
  return (
    <Badge
      variant="outline" data-handoff={output}
      className="pointer-events-none absolute rounded-full bg-background"
      style={{ transform: `translate(-50%, -100%) translate(${x}px, ${y - 12}px)` }}
    >
      <OutputIcon className="size-3 text-primary" />{short} →
    </Badge>
  );
}

function FirstStepHint({ x, y }: { readonly x: number; readonly y: number }) {
  return (
    <span className="pointer-events-none absolute text-xs whitespace-nowrap text-muted-foreground" style={{ transform: `translate(28px, -50%) translate(${x}px, ${y}px)` }}>
      Click + to add the first step
    </span>
  );
}

// ── Sub-node connectors ─────────────────────────────────────────────────────────────────────────────────────────

/** The dashed curve from an AI step to one of its circles: amber into "Pick model"; the last model's carries a small `+` to add another. */
export function SubNodeDashedEdge({ id, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: CanvasEdgeProps) {
  const { select } = useCanvasActions();
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const needsModel = target.startsWith('pick:');
  const step = data?.step;
  return (
    <>
      <BaseEdge id={id} path={path} style={{ stroke: needsModel ? TONES.warning : mix('muted', 70), strokeWidth: 1.4, strokeDasharray: '5 4' }} />
      {data?.addModel === true && step !== undefined && (
        <EdgeLabelRenderer>
          <OnEdge x={labelX} y={labelY}>
            <Button
              type="button"
              size="icon"
              variant="outline"
              aria-label={`Add a model to ${step}`}
              onClick={() => select({ id: `pick:${step}`, kind: 'pick', step })}
              className="size-4 rounded-full bg-background text-muted-foreground hover:text-foreground [&_svg]:size-2.5"
            >
              <Icon name="plus" size={12} />
            </Button>
          </OnEdge>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

// ── Repair loop ─────────────────────────────────────────────────────────────────────────────────────────────────

type LoopKind = Extract<EdgeKind, 'fails' | 'changes-needed' | 're-test' | 'still-failing'>;

const LOOP: Readonly<Record<LoopKind, { readonly tone: Tone; readonly percent: number; readonly dash?: string }>> = {
  fails: { tone: 'destructive', percent: 75, dash: '6 4' },
  'changes-needed': { tone: 'destructive', percent: 75, dash: '6 4' },
  're-test': { tone: 'success', percent: 70 },
  'still-failing': { tone: 'warning', percent: 75, dash: '3 4' },
};

const LABEL_TEXT: Readonly<Record<Tone, string>> = { muted: 'text-muted-foreground', destructive: 'text-destructive', success: 'text-success', warning: 'text-warning' };

/** Repair's loop: `fails` and `changes needed` into Repair, `re-test` back to the check, `still failing` on to the owner or Lead; each labelled. */
export function RepairLoopEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: CanvasEdgeProps) {
  const look = LOOP[(data?.kind ?? 'fails') as LoopKind];
  const [path, labelX, labelY] = getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, borderRadius: 12, offset: 24 });
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerUrl(look.tone)}
        style={{ stroke: mix(look.tone, look.percent), strokeWidth: 1.5, ...(look.dash === undefined ? {} : { strokeDasharray: look.dash }) }}
      />
      <EdgeLabelRenderer>
        <OnEdge x={labelX} y={labelY}>
          <span className={cn('pointer-events-none rounded-sm bg-background px-1 text-[10px] whitespace-nowrap', LABEL_TEXT[look.tone])}>{data?.label}</span>
        </OnEdge>
      </EdgeLabelRenderer>
    </>
  );
}
