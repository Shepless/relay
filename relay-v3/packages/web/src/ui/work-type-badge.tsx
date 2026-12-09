import { DEFAULT_WORKFLOW_TEMPLATES, type WorkflowDefinition } from '@relay-v3/contract';
import { BookOpen, Bug, FlaskConical, Rocket, Sparkles, Undo2, Workflow, type LucideIcon } from 'lucide-react';
import { Badge } from './badge';
import { cn } from './cn';

/**
 * The one visual grammar for what a slice is (its workflow), shared by every screen that shows it, so a Feature reads
 * the same on the Roadmap, the graph, the Board, Releases, the Lead rail and Workflows. Each type has its own colour
 * (`--work-*` in tokens.css) and its own icon, so colour is never the only cue. Where a slice stands is `status-dot`.
 */
type Kind = WorkflowDefinition['kind'];
type WorkTone = 'feature' | 'bugfix' | 'docs' | 'spike' | 'revert' | 'release' | 'custom';
type Size = 'xs' | 'sm' | 'md';

/** A type's 12% wash and ink in its colour. */
export const WORK_WASH: Readonly<Record<WorkTone, string>> = {
  feature: 'bg-work-feature/12 text-work-feature',
  bugfix: 'bg-work-bugfix/12 text-work-bugfix',
  docs: 'bg-work-docs/12 text-work-docs',
  spike: 'bg-work-spike/12 text-work-spike',
  revert: 'bg-work-revert/12 text-work-revert',
  release: 'bg-work-release/12 text-work-release',
  custom: 'bg-work-custom/12 text-work-custom',
};

const ICON: Readonly<Record<WorkTone, LucideIcon>> = {
  feature: Sparkles, bugfix: Bug, docs: BookOpen, spike: FlaskConical, revert: Undo2, release: Rocket, custom: Workflow,
};

/** A workflow kind's tone: what a custom workflow of that kind, and a built-in thinking one, is coloured as. */
export const KIND_VARIANT: Readonly<Record<Kind, WorkTone>> = { delivery: 'feature', thinking: 'spike', release: 'release' };

const BUILT_IN: ReadonlyMap<string, { readonly word: string; readonly tone: WorkTone }> = new Map([
  ['feature', { word: 'Feature', tone: 'feature' }],
  ['bugfix', { word: 'Bug fix', tone: 'bugfix' }],
  ['docs', { word: 'Docs', tone: 'docs' }],
  ['revert', { word: 'Revert', tone: 'revert' }],
  ['release', { word: 'Release', tone: 'release' }],
]);

interface WorkType {
  readonly slug: string;
  /** The workflow's kind and title, when known: a custom workflow is coloured by its kind and named by its title. */
  readonly kind?: Kind;
  readonly title?: string;
}

/**
 * A workflow's word, tone and icon: the built-ins by slug, the other built-in templates (spike and the thinking ones)
 * by their title and kind, a custom one by its title and kind under the one custom icon, an unknown one plainly.
 */
export function workTypeOf({ slug, kind, title }: WorkType): { readonly word: string; readonly tone: WorkTone; readonly icon: LucideIcon } {
  const builtIn = BUILT_IN.get(slug);
  if (builtIn !== undefined) return { ...builtIn, icon: ICON[builtIn.tone] };
  // own keys only, so a slug such as `constructor` never reads an inherited one
  const template = Object.hasOwn(DEFAULT_WORKFLOW_TEMPLATES, slug) ? DEFAULT_WORKFLOW_TEMPLATES[slug as keyof typeof DEFAULT_WORKFLOW_TEMPLATES] : undefined;
  if (template !== undefined) {
    const tone = KIND_VARIANT[template.kind];
    return { word: title ?? template.title, tone, icon: ICON[tone] };
  }
  return { word: title ?? slug, tone: kind === undefined ? 'custom' : KIND_VARIANT[kind], icon: Workflow };
}

const TILE: Readonly<Record<Size, string>> = {
  xs: 'size-4 rounded-[3px] [&>svg]:size-2.5',
  sm: 'size-5 rounded-sm [&>svg]:size-3',
  md: 'size-6 rounded-md [&>svg]:size-3.5',
};
const BADGE_ICON: Readonly<Record<Size, string>> = { xs: '[&>svg]:size-2.5', sm: '[&>svg]:size-3', md: '[&>svg]:size-3.5' };

type WorkTypeProps = WorkType & { readonly size?: Size; readonly className?: string };

/** A workflow's icon alone on a 12% tile of its colour, named for assistive tech by its word. */
export function WorkTypeIcon({ size = 'sm', className, ...type }: WorkTypeProps) {
  const { word, tone, icon: Icon } = workTypeOf(type);
  return (
    <span data-slot="work-type-icon" data-tone={tone} role="img" aria-label={word} className={cn('inline-flex shrink-0 items-center justify-center', TILE[size], WORK_WASH[tone], className)}>
      <Icon aria-hidden />
    </span>
  );
}

/** A workflow's icon and word on a 12% wash of its colour. */
export function WorkTypeBadge({ size = 'sm', className, ...type }: WorkTypeProps) {
  const { word, tone, icon: Icon } = workTypeOf(type);
  return (
    <Badge data-tone={tone} size={size} className={cn('border-transparent', WORK_WASH[tone], BADGE_ICON[size], className)}>
      <Icon aria-hidden />
      {word}
    </Badge>
  );
}
