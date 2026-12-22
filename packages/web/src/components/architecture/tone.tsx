import type { RpcOutput } from '@relay-v3/contract';
import type { CSSProperties } from 'react';
import type { IconName } from '../relay/Icon';

export type ArchitectureView = RpcOutput<'architecture.get'>;
export type ArchitecturePart = ArchitectureView['parts'][number];
export type ArchitectureLink = ArchitectureView['links'][number];
export type ArchitectureFileMetric = ArchitecturePart['topFiles'][number];
export type ArchitectureFinding = ArchitectureView['findings'][number];
export type ArchitectureTone = ArchitecturePart['tone'];
export type BlueprintRole = NonNullable<ArchitectureView['roles']>[number];

export interface ArchitectureTile {
  readonly id: string;
  readonly kind: 'file' | 'group';
  readonly partId: string;
  readonly label: string;
  readonly subtitle: string;
  readonly weight: number;
  readonly tone: ArchitectureTone;
  readonly path: string;
  readonly linkedFiles: readonly string[];
  readonly edits: number;
  readonly failedBuilds: number;
}

/** Synthesizes Bento tiles from compact per-part keyFiles/topFiles and co-change groups. */
export function tilesFromView(view: Pick<ArchitectureView, 'parts' | 'coChangeGroups'>): ArchitectureTile[] {
  const byPath = new Map<string, ArchitectureFileMetric>();
  for (const part of view.parts) {
    for (const file of part.keyFiles ?? part.topFiles) byPath.set(file.path, file);
  }
  const groupedPaths = new Set<string>();
  const tiles: ArchitectureTile[] = [];
  for (const group of view.coChangeGroups) {
    const primary = byPath.get(group.primaryFile);
    if (!primary) continue;
    for (const filePath of group.files) groupedPaths.add(filePath);
    const weight = group.files.reduce((sum, p) => sum + (byPath.get(p)?.lines ?? 0), 0);
    const failedBuilds = group.files.reduce((sum, p) => sum + (byPath.get(p)?.failedBuilds ?? 0), 0);
    tiles.push({
      id: `group:${group.primaryFile}`, kind: 'group', partId: primary.partId, label: group.label, subtitle: group.detail,
      weight, tone: failedBuilds >= 2 ? 'trouble' : 'watch', path: group.primaryFile,
      linkedFiles: group.files.filter((p) => p !== group.primaryFile), edits: group.sharedCommits, failedBuilds,
    });
  }
  for (const file of byPath.values()) {
    if (groupedPaths.has(file.path)) continue;
    tiles.push({
      id: file.path, kind: 'file', partId: file.partId, label: file.name, subtitle: file.subtitle,
      weight: Math.max(1, file.lines), tone: file.tone, path: file.path, linkedFiles: [], edits: file.edits, failedBuilds: file.failedBuilds,
    });
  }
  const rank = (tone: ArchitectureTone) => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);
  return tiles.sort((a, b) => rank(b.tone) - rank(a.tone) || b.weight - a.weight || a.id.localeCompare(b.id));
}

/** Shared semantic pill/border styles derived solely from CSS tokens so tones stay consistent across map and bento. */
export const TONE_DOT: Readonly<Record<ArchitectureTone, string>> = {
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

export const NODE_TONE_STYLE: Readonly<Record<ArchitectureTone, CSSProperties | undefined>> = {
  calm: undefined,
  watch: {
    borderColor: 'color-mix(in srgb, var(--warning) 50%, transparent)',
    boxShadow: '0 0 0 3px color-mix(in srgb, var(--warning) 9%, transparent), 0 8px 28px color-mix(in srgb, var(--warning) 12%, transparent)',
  },
  trouble: {
    borderColor: 'color-mix(in srgb, var(--destructive) 55%, transparent)',
    boxShadow: '0 0 0 3px color-mix(in srgb, var(--destructive) 9%, transparent), 0 8px 28px color-mix(in srgb, var(--destructive) 12%, transparent)',
  },
};

export const TILE_TONE_STYLE: Readonly<Record<ArchitectureTone, CSSProperties | undefined>> = {
  calm: undefined,
  watch: {
    backgroundColor: 'color-mix(in srgb, var(--warning) 13%, var(--card))',
    borderColor: 'color-mix(in srgb, var(--warning) 50%, transparent)',
    boxShadow: 'inset 0 0 24px color-mix(in srgb, var(--warning) 8%, transparent)',
  },
  trouble: {
    backgroundColor: 'color-mix(in srgb, var(--destructive) 15%, var(--card))',
    borderColor: 'color-mix(in srgb, var(--destructive) 55%, transparent)',
    boxShadow: 'inset 0 0 24px color-mix(in srgb, var(--destructive) 10%, transparent)',
  },
};

export const TILE_SUB_COLOR: Readonly<Record<ArchitectureTone, string | undefined>> = {
  calm: undefined,
  watch: 'color-mix(in srgb, var(--warning) 85%, var(--foreground))',
  trouble: 'color-mix(in srgb, var(--destructive) 80%, var(--foreground))',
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

/** Optional or external roles draw with dashed borders and muted status pills. */
export const isDashedRole = (role: Pick<BlueprintRole, 'optional' | 'kind'>): boolean =>
  role.optional || role.kind === 'external';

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
