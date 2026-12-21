import { Fragment, type ReactNode } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { DrillPage } from '../relay/Mobile';
import { DetailHeader, MasterDetail, Rail, RailItem } from '../relay/Templates';
import {
  isDashedRole, roleIconOf, StatusPill, TILE_SUB_COLOR, TILE_TONE_STYLE, TONE_DOT,
  type ArchitectureFinding, type ArchitecturePart, type ArchitectureTone, type ArchitectureView, type BlueprintRole,
} from './tone';
import { WorthFixingList } from './WorthFixingList';

type ArchitecturePattern = NonNullable<ArchitectureView['patterns']>[number];
type RoleBound = BlueprintRole['owns'][number];

interface ResolvedDrillTarget {
  readonly role: BlueprintRole;
  readonly part: ArchitecturePart | null;
  readonly roles: readonly BlueprintRole[];
}

interface ArchitectureRoleDrillProps {
  readonly projectId: string;
  readonly view: ArchitectureView;
  readonly target: ResolvedDrillTarget;
  readonly phone: boolean;
  /** Failure/status notices; the phone drill replaces the page shell that shows them on desktop. */
  readonly notices?: ReactNode;
  readonly busyAction: boolean;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}

interface DisplayStep {
  readonly order: number; readonly title: string; readonly summary: string;
  readonly file: string | null; readonly tone: ArchitectureTone; readonly statusLabel: string | null;
}

interface FolderTile {
  readonly path: string; readonly name: string; readonly lines: number; readonly failedBuilds: number;
  readonly tone: ArchitectureTone; readonly subtitle: string; readonly linked: boolean;
}

interface FolderGroup {
  readonly folder: string; readonly label: string; readonly tiles: readonly FolderTile[]; readonly overflow: number;
}

const STEP_BORDER: Readonly<Record<ArchitectureTone, string | undefined>> = {
  calm: undefined,
  watch: 'color-mix(in srgb, var(--warning) 50%, transparent)',
  trouble: 'color-mix(in srgb, var(--destructive) 55%, transparent)',
};
const LINKED_STYLE = {
  borderStyle: 'dashed',
  borderColor: 'color-mix(in srgb, var(--warning) 50%, transparent)',
  backgroundColor: 'color-mix(in srgb, var(--warning) 6%, var(--card))',
} as const;
const MUTED_PILL_STYLE = { backgroundColor: 'color-mix(in srgb, var(--foreground) 5%, transparent)', color: 'var(--muted-foreground)' } as const;

const toneRank = (tone: ArchitectureTone): number => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);
const fileNameOf = (filePath: string): string => filePath.split('/').pop() ?? filePath;
const cleanDir = (p: string): string => p.replace(/\/+$/, '');
const shortFileLabel = (filePath: string): string => filePath.split('/').filter(Boolean).slice(-2).join('/');
const titleFromFolder = (folder: string): string =>
  (cleanDir(folder).split('/').filter(Boolean).pop() ?? 'root').replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());

function folderOfPath(filePath: string, partPath: string): string {
  const prefix = partPath === '.' ? '' : `${cleanDir(partPath)}/`;
  const rel = prefix !== '' && filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
  const parts = rel.replace(/^src\//, '').split('/');
  return parts.length <= 1 ? 'src/' : `${parts[0]}/`;
}

function synthesizeRole(part: ArchitecturePart): BlueprintRole {
  const shared = /contract|shared|common|types/i.test(`${part.id} ${part.path}`);
  return {
    id: part.id, tierId: 'core', kind: shared ? 'shared' : 'internal', optional: false, name: part.name,
    summary: part.summary, ...(part.overview ? { overview: part.overview } : {}), paths: [part.path],
    owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: part.troubleCount,
    watchCount: part.watchCount, tone: part.tone, statusLabel: part.statusLabel, partId: part.id,
  };
}

function findRoleMatch(roles: readonly BlueprintRole[], roleParam: string | null, partParam: string | null): BlueprintRole | null {
  if (roleParam !== null) {
    const byRole = roles.find((r) => r.id === roleParam) ?? roles.find((r) => r.partId === roleParam);
    if (byRole) return byRole;
  }
  return partParam === null ? null : (roles.find((r) => r.partId === partParam) ?? roles.find((r) => r.id === partParam) ?? null);
}

function resolveFallbackTarget(view: ArchitectureView, roles: readonly BlueprintRole[], id: string | null): ResolvedDrillTarget | null {
  const part = id === null ? null : (view.parts.find((p) => p.id === id) ?? null);
  if (!part) return null;
  const role = synthesizeRole(part);
  return { role, part, roles: roles.some((r) => r.id === role.id) ? roles : [...roles, role] };
}

/** Resolves `?role=<id>` (and legacy `?part=<id>`) across AI-enriched roles (including external/optional) and fallback static parts. */
export function resolveDrillTarget(view: ArchitectureView | null, partParam: string | null, roleParam: string | null): ResolvedDrillTarget | null {
  if (view === null || !view.enabled || !view.hasSnapshot || (partParam === null && roleParam === null)) return null;
  const roles = view.roles && view.roles.length > 0 ? view.roles : view.parts.map(synthesizeRole);
  const matched = findRoleMatch(roles, roleParam, partParam);
  if (!matched) return resolveFallbackTarget(view, roles, partParam ?? roleParam);
  const part = matched.partId ? (view.parts.find((p) => p.id === matched.partId) ?? null) : null;
  return { role: matched, part, roles };
}

function collectLinkedPaths(view: ArchitectureView, partId: string): ReadonlySet<string> {
  const linked = new Set<string>();
  const addExcept = (files: readonly string[], primary: string) => {
    for (const file of files) if (file !== primary) linked.add(file);
  };
  for (const group of view.coChangeGroups) addExcept(group.files, group.primaryFile);
  for (const finding of view.findings) {
    if (finding.partId === partId || finding.partId === null) addExcept(finding.linkedFiles, finding.path);
  }
  for (const tile of view.tiles) if (tile.partId === partId) addExcept(tile.linkedFiles, tile.path);
  return linked;
}

function filesForPart(view: ArchitectureView, part: ArchitecturePart, ownedFiles: ArchitectureView['files']): readonly FolderTile[] {
  const linkedPaths = collectLinkedPaths(view, part.id);
  const byPath = new Map<string, FolderTile>();
  for (const file of ownedFiles) {
    byPath.set(file.path, {
      path: file.path, name: file.name, lines: file.lines, failedBuilds: file.failedBuilds,
      tone: file.tone, subtitle: file.subtitle || `${file.lines} lines`, linked: linkedPaths.has(file.path),
    });
  }
  for (const tile of view.tiles) {
    if (tile.partId !== part.id) continue;
    if (!byPath.has(tile.path)) {
      byPath.set(tile.path, {
        path: tile.path, name: fileNameOf(tile.path), lines: tile.weight, failedBuilds: tile.failedBuilds,
        tone: tile.tone, subtitle: tile.subtitle, linked: linkedPaths.has(tile.path),
      });
    }
    for (const lp of tile.linkedFiles) {
      if (!byPath.has(lp)) {
        byPath.set(lp, { path: lp, name: fileNameOf(lp), lines: 0, failedBuilds: 0, tone: 'calm', subtitle: 'Edited together', linked: true });
      }
    }
  }
  return [...byPath.values()].sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.failedBuilds - a.failedBuilds || b.lines - a.lines);
}

function folderGroupsOf(part: ArchitecturePart, files: readonly FolderTile[]): readonly FolderGroup[] {
  const grouped = new Map<string, FolderTile[]>();
  const metricFolderByPath = new Map(part.topFiles.map((file) => [file.path, file.folder]));
  for (const file of files) {
    const raw = metricFolderByPath.get(file.path);
    const folder = raw && raw.trim() !== '' ? (raw.endsWith('/') ? raw : `${raw}/`) : folderOfPath(file.path, part.path);
    grouped.set(folder, [...(grouped.get(folder) ?? []), file]);
  }
  return [...grouped.entries()]
    .sort((a, b) => Math.max(...b[1].map((i) => toneRank(i.tone))) - Math.max(...a[1].map((i) => toneRank(i.tone))) || b[1].length - a[1].length)
    .slice(0, 4)
    .map(([folder, items]) => ({ folder, label: titleFromFolder(folder), tiles: items.slice(0, 3), overflow: Math.max(0, items.length - 3) }));
}

function deriveDisplaySteps(role: BlueprintRole, part: ArchitecturePart | null, groups: readonly FolderGroup[]): readonly DisplayStep[] {
  if (role.flowSteps.length > 0) {
    return role.flowSteps.slice(0, 4).map((step) => ({
      order: step.order, title: step.title, summary: step.summary, file: step.file, tone: step.tone ?? 'calm', statusLabel: null,
    }));
  }
  if (part?.flowSteps && part.flowSteps.length > 0) {
    return part.flowSteps.slice(0, 4).map((step) => ({
      order: step.order, title: step.name, summary: step.summary, file: step.topFile, tone: step.tone, statusLabel: step.statusLabel,
    }));
  }
  return groups.slice(0, 4).map((group, idx) => {
    const lead = group.tiles[0];
    const tone: ArchitectureTone = group.tiles.some((t) => t.tone === 'trouble') ? 'trouble' : group.tiles.some((t) => t.tone === 'watch') ? 'watch' : 'calm';
    const total = group.tiles.length + group.overflow;
    return {
      order: idx + 1, title: group.label, summary: `${total} ${total === 1 ? 'file' : 'files'} inside ${group.folder}`,
      file: lead?.path ?? null, tone, statusLabel: tone === 'calm' ? 'Clean' : (lead?.name ?? 'Watch'),
    };
  });
}

const pathMatchesRole = (filePath: string, rolePaths: readonly string[]): boolean =>
  rolePaths.some((raw) => {
    const base = cleanDir(raw);
    return base !== '' && base !== '.' && (filePath === base || filePath.startsWith(`${base}/`));
  });

function patternsForRole(role: BlueprintRole, patterns: readonly ArchitecturePattern[], rootFiles: ArchitectureView['files'] | null): readonly ArchitecturePattern[] {
  if (patterns.length === 0) return [];
  if (role.patternIds.length > 0) {
    const ids = new Set(role.patternIds);
    return patterns.filter((pattern) => ids.has(pattern.id));
  }
  // The scanner assigns leftover files to ".". Its path alone cannot identify them.
  const rootPaths = rootFiles && new Set(rootFiles.map((file) => file.path));
  const matches = (path: string) => rootPaths?.has(path) ?? pathMatchesRole(path, role.paths);
  return patterns.filter((p) => p.files.some(matches) || p.driftingFiles.some(matches));
}

const findingsForRole = (view: ArchitectureView, role: BlueprintRole, part: ArchitecturePart | null): readonly ArchitectureFinding[] =>
  view.findings.filter((f) => part !== null ? f.partId === part.id : pathMatchesRole(f.path, role.paths));

function BoundaryColumn({ testId, icon, iconClass, heading, items }: {
  readonly testId: 'owns' | 'stays-out'; readonly icon: 'circle-check' | 'ban';
  readonly iconClass: string; readonly heading: string; readonly items: readonly RoleBound[];
}) {
  return (
    <div data-boundary-col={testId} className="min-w-0">
      <span className="relay-overline flex items-center gap-1.5 border-b border-hairline pb-1.5 text-muted-foreground">
        <Icon name={icon} size={14} className={iconClass} />{heading}
      </span>
      {items.length === 0 ? (
        <p className="m-0 border-b border-hairline py-2 text-xs text-muted-foreground">None noted yet.</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {items.map((item) => (
            <li key={`${item.label}:${item.detail ?? ''}`} className="flex items-baseline gap-2.5 border-b border-hairline py-2 text-[13px] leading-[18px]">
              <span className="min-w-0 flex-1 text-foreground">{item.label}</span>
              {item.detail && <span className="shrink-0 text-xs whitespace-nowrap text-foreground/42">{item.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FlowCards({ steps }: { readonly steps: readonly DisplayStep[] }) {
  if (steps.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <span className="relay-overline text-muted-foreground">How work moves through it</span>
      <div className="flex flex-col items-stretch lg:flex-row">
        {steps.map((step, idx) => (
          <Fragment key={`${step.order}-${step.title}`}>
            {idx > 0 && (
              <div aria-hidden="true" className="grid h-5 shrink-0 place-items-center text-foreground/42 lg:h-auto lg:w-6">
                <Icon name="arrow-right" size={16} className="rotate-90 lg:rotate-0" />
              </div>
            )}
            <div data-flow-step={step.order} className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-[12px] border border-edge bg-card p-3" style={STEP_BORDER[step.tone] ? { borderColor: STEP_BORDER[step.tone] } : undefined}>
              <div className="flex items-center gap-2 whitespace-nowrap">
                <span className="grid size-5 shrink-0 place-items-center rounded-full bg-secondary text-[11px] font-semibold text-muted-foreground tabular-nums">{step.order}</span>
                <b className="truncate text-[13px] font-semibold text-foreground">{step.title}</b>
              </div>
              <p className="m-0 flex-1 text-xs leading-[17px] text-muted-foreground">{step.summary}</p>
              {step.file ? (
                <span title={step.file} className={cn('w-fit max-w-full truncate rounded-[5px] border border-edge bg-foreground/[0.04] px-1.5 font-mono text-[11px] leading-4', step.tone === 'trouble' ? 'text-destructive' : 'text-muted-foreground')} style={step.tone === 'trouble' ? { borderColor: STEP_BORDER.trouble } : undefined}>
                  {shortFileLabel(step.file)}
                </span>
              ) : step.statusLabel ? <StatusPill tone={step.tone} label={step.statusLabel} className="h-5 w-fit text-[11px]" /> : null}
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  );
}

function ActivePatternsList({ patterns }: { readonly patterns: readonly ArchitecturePattern[] }) {
  if (patterns.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <span className="relay-overline text-muted-foreground">Patterns active here</span>
      <ul aria-label="Patterns active here" className="m-0 list-none border-t border-hairline p-0">
        {patterns.map((pattern) => {
          const drifting = pattern.status === 'drifting';
          const count = pattern.driftCount > 0 ? pattern.driftCount : pattern.driftingFiles.length;
          const label = !drifting ? 'Consistent' : count > 0 ? `${count} ${count === 1 ? 'file' : 'files'} drifting` : 'Drifting';
          return (
            <li key={pattern.id} data-role-pattern={pattern.id} className="flex items-center gap-2.5 border-b border-hairline px-2 py-2.5 text-[13px]">
              <Icon name={drifting ? 'triangle-alert' : 'circle-check'} size={14} className={drifting ? 'text-warning' : 'text-success'} />
              <span className="min-w-0 flex-1 truncate text-foreground">{pattern.title}</span>
              <span className={cn('shrink-0 text-xs whitespace-nowrap', drifting ? 'text-warning' : 'text-muted-foreground')}>{label}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function FolderBentoGrid({ groups }: { readonly groups: readonly FolderGroup[] }) {
  if (groups.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <span className="relay-overline text-muted-foreground">{`Its ${groups.length} ${groups.length === 1 ? 'folder' : 'folders'}`}</span>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {groups.map((group) => (
          <div key={group.folder} data-drill-folder={group.folder} className="flex min-w-0 flex-col rounded-[12px] border border-edge bg-foreground/[0.025] p-2 md:min-h-[168px]">
            <div className="flex items-center gap-2 px-1 pb-2 text-xs whitespace-nowrap">
              <b className="truncate text-[12.5px] font-semibold text-foreground">{group.label}</b>
              <span className="rounded-[5px] border border-edge bg-foreground/5 px-1.5 font-mono text-[11px] leading-4 text-muted-foreground">{group.folder}</span>
            </div>
            <div className="grid min-h-0 flex-1 grid-cols-2 gap-1 md:grid-cols-3 md:grid-rows-2">
              {group.tiles.map((tile, idx) => {
                const isLead = idx === 0;
                const style = tile.linked && tile.tone === 'calm' ? LINKED_STYLE : { ...TILE_TONE_STYLE[tile.tone], ...(tile.linked ? { borderStyle: 'dashed' as const } : {}) };
                return (
                  <div key={tile.path} data-drill-tile={tile.name} data-linked={tile.linked ? 'true' : undefined} className={cn('relative flex min-h-[60px] min-w-0 flex-col justify-end overflow-hidden rounded-[8px] border border-edge bg-card px-[9px] py-[7px]', isLead && 'col-span-2 md:row-span-2')} style={style}>
                    {tile.tone !== 'calm' && <span aria-hidden="true" className="absolute top-[7px] right-2 size-[7px] rounded-full" style={{ backgroundColor: TONE_DOT[tile.tone] }} />}
                    <b className="break-words font-mono text-[12px] leading-4 font-medium text-foreground md:truncate md:whitespace-nowrap">{tile.name}</b>
                    {(isLead || tile.linked) && (
                      <small className="mt-0.5 truncate text-[11.5px] leading-4 text-muted-foreground" style={TILE_SUB_COLOR[tile.tone] ? { color: TILE_SUB_COLOR[tile.tone] } : undefined}>
                        {tile.linked && tile.tone === 'calm' ? 'Edited together' : tile.subtitle}
                      </small>
                    )}
                  </div>
                );
              })}
              {group.overflow > 0 && (
                <div className="flex min-h-[60px] min-w-0 items-center justify-center rounded-[8px] border border-dashed border-edge px-[9px] py-[7px] text-center">
                  <small className="text-[11.5px] leading-4 text-muted-foreground tabular-nums">+ {group.overflow}</small>
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function railCue(item: BlueprintRole): { readonly text: string; readonly color: string | null } {
  if (item.troubleCount > 0) return { text: String(item.troubleCount), color: TONE_DOT[item.tone] };
  if (item.watchCount > 0) return { text: String(item.watchCount), color: TONE_DOT[item.tone] };
  if (item.kind === 'external' && (/external/i.test(item.statusLabel) || !item.optional)) return { text: 'External', color: null };
  if (item.optional) return { text: 'Optional', color: null };
  return { text: 'Clean', color: TONE_DOT[item.tone] };
}

function RoleRail({ projectId, roles, selectedId }: { readonly projectId: string; readonly roles: readonly BlueprintRole[]; readonly selectedId: string }) {
  return (
    <Rail label="Roles" resize={{ width: 240, handle: null }}>
      {roles.map((item) => {
        const cue = railCue(item);
        return (
          <RailItem key={item.id} selected={item.id === selectedId} onClick={() => navigate(projectHref(projectId, 'architecture', { role: item.id }))}>
            <Icon name={roleIconOf(item)} size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-[13px] leading-5 font-medium text-foreground">{item.name}</span>
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
              <i aria-hidden="true" className={cn('size-1.5 rounded-full', cue.color === null && 'bg-foreground/40')} style={cue.color ? { backgroundColor: cue.color } : undefined} />
              {cue.text}
            </span>
          </RailItem>
        );
      })}
    </Rail>
  );
}

function RoleDrillBody({ projectId, view, role, part, busyAction, onKeepAsIs }: {
  readonly projectId: string; readonly view: ArchitectureView; readonly role: BlueprintRole;
  readonly part: ArchitecturePart | null; readonly busyAction: boolean; readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}) {
  const metrics = part ? view.files.filter((file) => file.partId === part.id) : [];
  const ownedFiles = metrics.length > 0 ? metrics : part?.topFiles ?? [];
  const groups = part ? folderGroupsOf(part, filesForPart(view, part, ownedFiles)) : [];
  const overview = role.overview?.trim() || part?.overview?.trim() || role.summary;
  const hasBounds = role.owns.length > 0 || role.staysOutOf.length > 0;
  return (
    <div className="flex flex-col gap-6 tabular-nums">
      <p className="m-0 max-w-2xl text-[14px] leading-[22px] text-muted-foreground">{overview}</p>
      {hasBounds && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6">
          <BoundaryColumn testId="owns" icon="circle-check" iconClass="text-success" heading="Owns" items={role.owns} />
          <BoundaryColumn testId="stays-out" icon="ban" iconClass="text-muted-foreground" heading="Stays out of" items={role.staysOutOf} />
        </div>
      )}
      <FlowCards steps={deriveDisplaySteps(role, part, groups)} />
      <ActivePatternsList patterns={patternsForRole(role, view.patterns ?? [], part?.path === '.' ? ownedFiles : null)} />
      <FolderBentoGrid groups={groups} />
      <WorthFixingList projectId={projectId} findings={findingsForRole(view, role, part)} busyAction={busyAction} onKeepAsIs={onKeepAsIs} variant="drill" />
    </div>
  );
}

/** `?role=<id>` (legacy `?part=<id>`) role drill-down: 2-pane `MasterDetail` ROLES rail on desktop, `DrillPage` push on mobile. */
export function ArchitectureRoleDrill({ projectId, view, target, phone, notices, busyAction, onKeepAsIs }: ArchitectureRoleDrillProps) {
  const { role, part, roles } = target;
  const backTo = projectHref(projectId, 'architecture');
  const pathText = role.paths[0] && role.kind !== 'external' ? role.paths[0] : null;
  const pathChip = pathText ? <span className="rounded-[5px] border border-edge bg-foreground/5 px-1.5 font-mono text-[11px] leading-4 font-normal text-muted-foreground">{pathText}</span> : null;
  const statusPill = isDashedRole(role) && role.tone === 'calm' ? (
    <span className="inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full px-[9px] text-[11.5px] font-medium whitespace-nowrap" style={MUTED_PILL_STYLE}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-foreground/40" />{role.statusLabel}
    </span>
  ) : <StatusPill tone={role.tone} label={role.statusLabel} />;
  const body = <RoleDrillBody projectId={projectId} view={view} role={role} part={part} busyAction={busyAction} onKeepAsIs={onKeepAsIs} />;
  if (phone) {
    return (
      <DrillPage
        title={role.name} backLabel="Architecture" backTo={backTo}
        below={notices == null ? undefined : <div className="flex flex-col gap-2 px-4 pt-3">{notices}</div>}
        header={<div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-2.5">{pathChip}{statusPill}</div>}
      >
        {body}
      </DrillPage>
    );
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-background">
      <MasterDetail
        rail={<RoleRail projectId={projectId} roles={roles} selectedId={role.id} />}
        detailHeader={(
          <DetailHeader
            className="px-0 pt-0 pb-0 md:px-0 md:pt-0"
            back={{ label: 'Architecture', onBack: () => navigate(backTo) }}
            title={<span className="flex flex-wrap items-center gap-2.5"><span>{role.name}</span>{pathChip}</span>}
            badges={statusPill}
          />
        )}
      >
        {body}
      </MasterDetail>
    </div>
  );
}
