import { DEFAULT_WORKFLOW_TEMPLATES, type WorkflowDefinition } from '@relay-v3/contract';
import { Badge, type BadgeVariant } from '../ui/badge';

/**
 * The one colour code for what a slice is (its workflow), shared by every screen that shows it, so a Feature reads
 * the same on the Roadmap, the graph, the Board, Releases and Workflows. Where a slice stands is `ui/status-badge`.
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
