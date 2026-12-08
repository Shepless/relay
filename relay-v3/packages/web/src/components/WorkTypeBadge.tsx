import { DEFAULT_WORKFLOW_TEMPLATES, type HoldKind, type LifecycleState, type SliceStatus, type WorkflowDefinition } from '@relay-v3/contract';
import { Badge, type BadgeVariant } from '../ui/badge';

/**
 * The one colour code for what a slice is (its workflow) and where it stands, shared by every screen that shows
 * either, so a Feature or a Running slice reads the same on the Roadmap, the graph, the Board, Releases and Workflows.
 */

type Kind = WorkflowDefinition['kind'];
interface Tone { readonly word: string; readonly variant: BadgeVariant }

/** A workflow kind's colour: what a custom workflow of that kind shows. */
export const KIND_VARIANT: Readonly<Record<Kind, BadgeVariant>> = { delivery: 'highlight', thinking: 'secondary', release: 'success' };

const BUILT_IN: ReadonlyMap<string, Tone> = new Map([
  ['feature', { word: 'Feature', variant: 'highlight' }],
  ['bugfix', { word: 'Bug fix', variant: 'destructive' }],
  ['docs', { word: 'Docs', variant: 'info' }],
  ['revert', { word: 'Revert', variant: 'warning' }],
  ['release', { word: 'Release', variant: 'success' }],
]);

interface WorkType {
  readonly slug: string;
  /** The workflow's kind and title, when known: a custom workflow is coloured by its kind and named by its title. */
  readonly kind?: Kind;
  readonly title?: string;
}

/** A workflow's word and colour: the built-ins by slug, the thinking ones by their title, a custom one by its kind. */
export function workTypeOf({ slug, kind, title }: WorkType): Tone {
  const builtIn = BUILT_IN.get(slug);
  if (builtIn !== undefined) return builtIn;
  const template = Object.hasOwn(DEFAULT_WORKFLOW_TEMPLATES, slug) ? DEFAULT_WORKFLOW_TEMPLATES[slug as keyof typeof DEFAULT_WORKFLOW_TEMPLATES] : undefined;
  const ofKind = kind ?? template?.kind;
  return { word: title ?? template?.title ?? slug, variant: ofKind === undefined ? 'outline' : KIND_VARIANT[ofKind] };
}

export function WorkTypeBadge({ className, ...type }: WorkType & { readonly className?: string }) {
  const { word, variant } = workTypeOf(type);
  return <Badge variant={variant} className={className}>{word}</Badge>;
}

interface Standing { readonly state: LifecycleState; readonly holdKind: HoldKind | null }

/** At its gate for the owner: the runner enters a gate with no hold, and an owner hold there is the same wait. */
export const atGate = ({ state, holdKind }: Standing): boolean => state === 'awaiting_gate' && (holdKind === null || holdKind === 'owner');

const STATE: Readonly<Record<LifecycleState, Tone>> = {
  planned: { word: 'Planned', variant: 'outline' },
  queued: { word: 'Queued', variant: 'info' },
  active: { word: 'Running', variant: 'highlight' },
  awaiting_gate: { word: 'At gate', variant: 'warning' },
  completed: { word: 'Merged', variant: 'success' },
  released: { word: 'Released', variant: 'success' },
};

/** Where a slice stands as one word and colour: at its gate, else held for the owner, else held by the system (stopped, out of quota), else its state. */
export function sliceStateOf(standing: Standing): Tone {
  const { state, holdKind } = standing;
  if (atGate(standing)) return STATE.awaiting_gate;
  if (holdKind === 'owner') return { word: 'Needs you', variant: 'warning' };
  if (holdKind !== null) return { word: 'Stopped', variant: 'secondary' };
  return STATE[state];
}

export function SliceStateBadge({ className, ...standing }: Standing & { readonly className?: string }) {
  const { word, variant } = sliceStateOf(standing);
  return <Badge variant={variant} className={className}>{word}</Badge>;
}

/** A state as a small dot, in the same colours as its badge. */
export const SLICE_STATE_DOT: Readonly<Record<LifecycleState, string>> = {
  planned: 'border border-muted-foreground bg-transparent',
  queued: 'bg-info',
  active: 'bg-primary',
  awaiting_gate: 'bg-warning',
  completed: 'bg-success',
  released: 'bg-success ring-2 ring-success/35',
};

type StatusKind = SliceStatus['kind'];

/** A status kind's badge colour: calm tints, with the highlight kept for the one slice being built. */
const STATUS_VARIANT: Readonly<Record<StatusKind, BadgeVariant>> = {
  planned: 'outline',
  queued: 'info',
  building: 'highlight',
  retrying: 'secondary',
  waiting_owner: 'warning',
  held: 'secondary',
  stopped: 'secondary',
  merged: 'success',
  released: 'success',
};

/** A status as a small dot, in the same colours as its badge: only a slice being built pulses. */
export const SLICE_STATUS_DOT: Readonly<Record<StatusKind, string>> = {
  planned: 'border border-muted-foreground bg-transparent',
  queued: 'bg-info',
  building: 'animate-pulse bg-primary',
  retrying: 'bg-muted-foreground',
  waiting_owner: 'bg-warning',
  held: 'bg-muted-foreground',
  stopped: 'bg-muted-foreground',
  merged: 'bg-success',
  released: 'bg-success ring-2 ring-success/35',
};

/** How a slice's status reads: its one label from `sliceStatusOf`, its badge colour and its dot. */
export function statusCueOf(status: SliceStatus): Tone & { readonly dot: string } {
  return { word: status.label, variant: STATUS_VARIANT[status.kind], dot: SLICE_STATUS_DOT[status.kind] };
}

export function SliceStatusBadge({ status, className }: { readonly status: SliceStatus; readonly className?: string }) {
  const { word, variant } = statusCueOf(status);
  return <Badge variant={variant} className={className}>{word}</Badge>;
}
