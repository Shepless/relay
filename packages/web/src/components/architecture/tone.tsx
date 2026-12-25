import {
  ARCHITECTURE_SEVERITY_LABELS, ARCHITECTURE_STATUS_LABELS, findingAreaOf, type ArchitectureFindingArea, type RpcOutput,
} from '@relay-v3/contract';
import type { CSSProperties } from 'react';
import { Icon, type IconName } from '../relay/Icon';

export type ArchitectureView = RpcOutput<'architecture.get'>;
export type ArchitecturePart = ArchitectureView['parts'][number];
export type ArchitectureLink = ArchitectureView['links'][number];
export type ArchitectureFinding = ArchitectureView['findings'][number];
type ArchitectureTone = ArchitecturePart['tone'];
export type BlueprintRole = NonNullable<ArchitectureView['roles']>[number];
export type ArchitecturePattern = NonNullable<ArchitectureView['patterns']>[number];

/** Open means still to do: not kept, and its quoted code has not gone. */
export const isOpenFinding = (finding: ArchitectureFinding): boolean => !finding.keptAsIs && finding.status !== 'may_be_fixed';

/** Open findings per issue group; `all` also counts those in neither. A large map lists only some of its findings, so
 *  the engine's own totals win over what is listed. */
export function openAreaCounts(
  { findings, bugCount, structureCount }: Pick<ArchitectureView, 'findings' | 'bugCount' | 'structureCount'>,
): Readonly<Record<'all' | ArchitectureFindingArea, number>> {
  const areas = findings.filter(isOpenFinding).map(findingAreaOf);
  const listed = (area: ArchitectureFindingArea | null) => areas.filter((each) => each === area).length;
  const bug = bugCount ?? listed('bug');
  const structure = structureCount ?? listed('structure');
  return { all: bug + structure + listed(null), bug, structure };
}

const touches = (paths: readonly string[], changed: ReadonlySet<string>): boolean => paths.some((path) => changed.has(path));

/** Whether any file the pattern rests on changed since the last review; the same files the engine asks about again. */
export const isPatternTouched = (pattern: ArchitecturePattern, changed: ReadonlySet<string>): boolean => touches(
  [...pattern.files, ...pattern.driftingFiles, ...(pattern.interfaceFiles ?? []), ...(pattern.implementations ?? [])], changed,
);

/** Whether a re-check could change something flagged: an issue or a drifting pattern that newer commits reached. */
export function hasStaleFlags({ review, changedFilesSinceReview, changedPathsSinceReview, findings, patterns = [] }: ArchitectureView): boolean {
  if (!review || changedFilesSinceReview === 0) return false;
  const changed = new Set(changedPathsSinceReview);
  return findings.some((finding) => !finding.keptAsIs && (finding.status === 'may_be_fixed' || touches([finding.path, ...finding.linkedFiles], changed)))
    || patterns.some((pattern) => pattern.status !== 'good' && isPatternTouched(pattern, changed));
}

/** A severity's dot and owner words, the same in the Issues list and the part details. */
export const SEVERITY: Readonly<Record<ArchitectureFinding['severity'], { readonly dot: string; readonly label: string; readonly rank: number }>> = {
  trouble: { dot: 'bg-destructive', label: ARCHITECTURE_SEVERITY_LABELS.trouble, rank: 2 },
  watch: { dot: 'bg-warning', label: ARCHITECTURE_SEVERITY_LABELS.watch, rank: 1 },
  info: { dot: 'bg-info', label: ARCHITECTURE_SEVERITY_LABELS.info, rank: 0 },
};

/** A part's health in the owner's words: the worst count first, else all good. */
export function partStatusLabel({ troubleCount, watchCount }: Pick<BlueprintRole, 'troubleCount' | 'watchCount'>): string {
  if (troubleCount > 0) return `${troubleCount} ${ARCHITECTURE_SEVERITY_LABELS.trouble.toLowerCase()}`;
  return watchCount > 0 ? `${watchCount} ${ARCHITECTURE_SEVERITY_LABELS.watch.toLowerCase()}` : 'All good';
}

/** A filter pill bar that scrolls sideways without scrollbars; the padding keeps tap areas unclipped, and any spill past it is cut. */
export const FILTER_SCROLL = '-my-1.5 max-w-full overflow-x-auto overflow-y-hidden py-1.5 scrollbar-none [&>div]:w-max [&>div]:max-w-none';

/** A quiet neutral pill for a fact about an item, not its verdict. */
export const NOTE_PILL = 'inline-flex h-[18px] shrink-0 items-center rounded-full bg-foreground/6 px-[7px] text-[11px] whitespace-nowrap';

/** Shared semantic pill/border styles derived solely from CSS tokens so tones stay consistent across the map and its details. */
const TONE_DOT: Readonly<Record<ArchitectureTone, string>> = {
  calm: 'var(--success)',
  watch: 'var(--warning)',
  trouble: 'var(--destructive)',
};

const PILL_STYLE: Readonly<Record<ArchitectureTone, CSSProperties>> = {
  calm: {
    backgroundColor: 'color-mix(in srgb, var(--foreground) 5%, transparent)',
    color: 'var(--muted-foreground)',
  },
  watch: {
    backgroundColor: 'color-mix(in srgb, var(--warning) 13%, transparent)',
    color: 'var(--warning)',
  },
  trouble: {
    backgroundColor: 'color-mix(in srgb, var(--destructive) 13%, transparent)',
    color: 'var(--destructive)',
  },
};

const PART_ICON_MATCHES: readonly (readonly [RegExp, IconName])[] = [
  [/(?:^|[\s\-_/])(?:web|ui|front|frontend|client|app|dashboard|site)(?:$|[\s\-_/])/i, 'monitor'],
  [/(?:^|[\s\-_/])(?:server|host|api|backend|gateway|http)(?:$|[\s\-_/])/i, 'server'],
  [/(?:^|[\s\-_/])(?:engine|core|worker|runtime|pipeline)(?:$|[\s\-_/])/i, 'cpu'],
  [/(?:^|[\s\-_/])(?:storage|db|data|database|sql|store|persist)(?:$|[\s\-_/])/i, 'database'],
  [/(?:^|[\s\-_/])(?:contract|shared|types|schema|proto|common)(?:$|[\s\-_/])/i, 'braces'],
  [/(?:^|[\s\-_/])(?:cli|bin|cmd|tool|tools)(?:$|[\s\-_/])/i, 'terminal'],
];

const EXTRA_ROLE_ICONS: readonly (readonly [RegExp, IconName])[] = [
  [/(?:^|[\s\-_/])(?:docker|sidecar|container|infra)(?:$|[\s\-_/])/i, 'container'],
  [/(?:^|[\s\-_/])(?:ai|runner|agent|claude|codex|cli|model)(?:$|[\s\-_/])/i, 'terminal'],
  [/(?:^|[\s\-_/])(?:blob|sqlite|postgres|redis|database|storage)(?:$|[\s\-_/])/i, 'database'],
  [/(?:^|[\s\-_/])(?:auth|shield|security)(?:$|[\s\-_/])/i, 'shield'],
  [/(?:^|[\s\-_/])(?:mcp|plug|external|webhook)(?:$|[\s\-_/])/i, 'plug'],
];

/** Chooses a Lucide glyph matching a role's id/name; falls back to `partIconOf`. */
export function roleIconOf(role: Pick<BlueprintRole, 'id' | 'name'>): IconName {
  const key = `${role.id} ${role.name}`;
  return EXTRA_ROLE_ICONS.find(([pattern]) => pattern.test(key))?.[1] ?? partIconOf(role);
}

/** Chooses a Lucide glyph matching a part's id/name; falls back to `package`. */
function partIconOf(part: Pick<ArchitecturePart, 'id' | 'name'>): IconName {
  const key = `${part.id} ${part.name}`;
  for (const [pattern, icon] of PART_ICON_MATCHES) {
    if (pattern.test(key)) return icon;
  }
  return 'package';
}

export function StatusPill({ tone, label, className = '' }: {
  readonly tone: ArchitectureTone;
  readonly label: string;
  readonly className?: string;
}) {
  return (
    <span
      className={`inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full px-[9px] text-[11.5px] font-medium whitespace-nowrap ${className}`}
      style={PILL_STYLE[tone]}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full" style={{ backgroundColor: TONE_DOT[tone] }} />
      {label}
    </span>
  );
}

/** A part's health on its card and details: a quiet dot when all is good, a tinted pill when not. External parts have none. */
export function PartHealth({ role }: { readonly role: BlueprintRole }) {
  if (role.kind === 'external') return null;
  if (role.troubleCount === 0 && role.watchCount === 0) {
    return (
      <span className="inline-flex h-[18px] shrink-0 items-center gap-1.5 text-[11.5px] font-medium whitespace-nowrap text-muted-foreground">
        <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />{partStatusLabel(role)}
      </span>
    );
  }
  return <StatusPill tone={role.troubleCount > 0 ? 'trouble' : 'watch'} label={partStatusLabel(role)} className="h-[18px]!" />;
}

const PATTERN_TAG: Readonly<Record<ArchitecturePattern['status'], { readonly className: string; readonly icon: IconName }>> = {
  good: { className: 'bg-success/13 text-success', icon: 'check' },
  mixed: { className: 'bg-warning/13 text-warning', icon: 'triangle-alert' },
  rethink: { className: 'bg-destructive/13 text-destructive', icon: 'rotate-ccw' },
};

/** A pattern's verdict, the same pill in the catalog and on the map's details. */
export function PatternTag({ status }: { readonly status: ArchitecturePattern['status'] }) {
  const tag = PATTERN_TAG[status];
  return (
    <span className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-full pr-2 pl-1.5 text-[11px] font-medium whitespace-nowrap ${tag.className}`}>
      <Icon name={tag.icon} size={12} />{ARCHITECTURE_STATUS_LABELS[status]}
    </span>
  );
}
