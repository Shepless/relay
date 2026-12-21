import { Fragment, type ReactNode } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { DrillPage } from '../relay/Mobile';
import { DetailHeader, MasterDetail, Rail, RailItem } from '../relay/Templates';
import {
  partIconOf,
  StatusPill,
  TILE_SUB_COLOR,
  TILE_TONE_STYLE,
  TONE_DOT,
  type ArchitectureFinding,
  type ArchitecturePart,
  type ArchitectureTone,
  type ArchitectureView,
} from './tone';
import { WorthFixingList } from './WorthFixingList';

interface ArchitecturePartDrillProps {
  readonly projectId: string;
  readonly view: ArchitectureView;
  readonly part: ArchitecturePart;
  readonly phone: boolean;
  /** Failure/status notices; the phone drill replaces the page shell that shows them on desktop. */
  readonly notices?: ReactNode;
  readonly busyAction: boolean;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}

type FlowStep = NonNullable<ArchitecturePart['flowSteps']>[number];

interface FolderTile {
  readonly path: string;
  readonly name: string;
  readonly lines: number;
  readonly failedBuilds: number;
  readonly tone: ArchitectureTone;
  readonly subtitle: string;
  readonly linked: boolean;
}

interface FolderGroup {
  readonly folder: string;
  readonly label: string;
  readonly tiles: readonly FolderTile[];
  readonly overflow: number;
}

function titleFromFolder(folder: string): string {
  const clean = folder.replace(/\/+$/, '').split('/').filter(Boolean).pop() ?? 'root';
  return clean.replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function folderOfPath(filePath: string, partPath: string): string {
  const prefix = partPath === '.' ? '' : `${partPath.replace(/\/+$/, '')}/`;
  const rel = prefix !== '' && filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
  const parts = rel.replace(/^src\//, '').split('/');
  if (parts.length <= 1) return 'src/';
  return `${parts[0]}/`;
}

function fileNameOf(filePath: string): string {
  return filePath.split('/').pop() ?? filePath;
}

function addLinkedExcept(target: Set<string>, files: readonly string[], primary: string): void {
  for (const file of files) {
    if (file !== primary) target.add(file);
  }
}

function collectLinkedPaths(view: ArchitectureView, partId: string): ReadonlySet<string> {
  const linked = new Set<string>();
  for (const group of view.coChangeGroups) addLinkedExcept(linked, group.files, group.primaryFile);
  for (const finding of view.findings) {
    if (finding.partId === partId || finding.partId === null) addLinkedExcept(linked, finding.linkedFiles, finding.path);
  }
  for (const tile of view.tiles) {
    if (tile.partId === partId) addLinkedExcept(linked, tile.linkedFiles, tile.path);
  }
  return linked;
}

function toneRank(tone: ArchitectureTone): number {
  return tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0;
}

function filesForPart(view: ArchitectureView, part: ArchitecturePart): readonly FolderTile[] {
  const linkedPaths = collectLinkedPaths(view, part.id);
  const byPath = new Map<string, FolderTile>();

  const metricFiles = view.files.filter((file) => file.partId === part.id);
  const sourceFiles = metricFiles.length > 0 ? metricFiles : part.topFiles;
  for (const file of sourceFiles) {
    byPath.set(file.path, {
      path: file.path,
      name: file.name,
      lines: file.lines,
      failedBuilds: file.failedBuilds,
      tone: file.tone,
      subtitle: file.subtitle || `${file.lines} lines`,
      linked: linkedPaths.has(file.path),
    });
  }

  for (const tile of view.tiles) {
    if (tile.partId !== part.id) continue;
    if (!byPath.has(tile.path)) {
      byPath.set(tile.path, {
        path: tile.path,
        name: fileNameOf(tile.path),
        lines: tile.weight,
        failedBuilds: tile.failedBuilds,
        tone: tile.tone,
        subtitle: tile.subtitle,
        linked: linkedPaths.has(tile.path),
      });
    }
    for (const linkedPath of tile.linkedFiles) {
      if (byPath.has(linkedPath)) continue;
      byPath.set(linkedPath, {
        path: linkedPath,
        name: fileNameOf(linkedPath),
        lines: 0,
        failedBuilds: 0,
        tone: 'calm',
        subtitle: 'Edited together',
        linked: true,
      });
    }
  }

  return [...byPath.values()].sort(
    (a, b) => toneRank(b.tone) - toneRank(a.tone) || b.failedBuilds - a.failedBuilds || b.lines - a.lines,
  );
}

function folderGroupsOf(part: ArchitecturePart, files: readonly FolderTile[]): readonly FolderGroup[] {
  const grouped = new Map<string, FolderTile[]>();
  const metricFolderByPath = new Map(part.topFiles.map((file) => [file.path, file.folder]));
  for (const file of files) {
    const raw = metricFolderByPath.get(file.path);
    const folder = raw && raw.trim() !== '' ? (raw.endsWith('/') ? raw : `${raw}/`) : folderOfPath(file.path, part.path);
    const list = grouped.get(folder) ?? [];
    list.push(file);
    grouped.set(folder, list);
  }
  return [...grouped.entries()]
    .sort((a, b) => {
      const worstA = Math.max(...a[1].map((item) => toneRank(item.tone)));
      const worstB = Math.max(...b[1].map((item) => toneRank(item.tone)));
      return worstB - worstA || b[1].length - a[1].length;
    })
    .slice(0, 4)
    .map(([folder, items]) => {
      const shown = items.slice(0, 3);
      return {
        folder,
        label: titleFromFolder(folder),
        tiles: shown,
        overflow: Math.max(0, items.length - shown.length),
      };
    });
}

function deriveFlowSteps(part: ArchitecturePart, groups: readonly FolderGroup[]): readonly FlowStep[] {
  if (part.flowSteps !== undefined && part.flowSteps.length > 0) return part.flowSteps.slice(0, 4);
  return groups.slice(0, 4).map((group, idx) => {
    const lead = group.tiles[0];
    const hasTrouble = group.tiles.some((tile) => tile.tone === 'trouble');
    const hasWatch = group.tiles.some((tile) => tile.tone === 'watch');
    const tone: ArchitectureTone = hasTrouble ? 'trouble' : hasWatch ? 'watch' : 'calm';
    return {
      order: idx + 1,
      folder: group.folder,
      name: group.label,
      summary: `${group.tiles.length + group.overflow} ${group.tiles.length + group.overflow === 1 ? 'file' : 'files'} inside ${group.folder}`,
      tone,
      statusLabel: tone === 'calm' ? 'Clean' : (lead?.name ?? 'Watch'),
      topFile: lead?.path ?? null,
    };
  });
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

function FlowCards({ steps }: { readonly steps: readonly FlowStep[] }) {
  if (steps.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <span className="relay-overline text-muted-foreground">How work moves through it</span>
      <div className="flex flex-col items-stretch lg:flex-row lg:items-stretch">
        {steps.map((step, idx) => (
          <Fragment key={`${step.order}-${step.folder}`}>
            {idx > 0 && (
              <div aria-hidden="true" className="grid h-[22px] shrink-0 place-items-center text-foreground/42 lg:h-auto lg:w-7">
                <Icon name="arrow-right" size={16} className="rotate-90 lg:rotate-0" />
              </div>
            )}
            <div
              data-flow-step={step.order}
              className="flex min-w-0 flex-1 flex-col rounded-[12px] border border-edge bg-card p-3"
              style={STEP_BORDER[step.tone] ? { borderColor: STEP_BORDER[step.tone] } : undefined}
            >
              <div className="flex items-center gap-2 whitespace-nowrap">
                <span className="grid size-5 shrink-0 place-items-center rounded-full bg-secondary text-[11px] font-semibold text-muted-foreground tabular-nums">
                  {step.order}
                </span>
                <b className="truncate text-[13px] font-semibold text-foreground">{step.name}</b>
              </div>
              <p className="mt-1.5 mb-2 text-xs leading-[17px] text-muted-foreground">{step.summary}</p>
              <StatusPill tone={step.tone} label={step.statusLabel} className="mt-auto h-5 w-fit text-[11px]" />
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  );
}

function FolderBentoGrid({ groups }: { readonly groups: readonly FolderGroup[] }) {
  if (groups.length === 0) return null;
  const heading = `Its ${groups.length} ${groups.length === 1 ? 'folder' : 'folders'}`;
  return (
    <div className="flex flex-col gap-2">
      <span className="relay-overline text-muted-foreground">{heading}</span>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        {groups.map((group) => (
          <div
            key={group.folder}
            data-drill-folder={group.folder}
            className="flex min-w-0 flex-col rounded-[12px] border border-edge bg-foreground/[0.025] p-2 md:min-h-[168px]"
          >
            <div className="flex items-center gap-2 px-1 pb-2 text-xs whitespace-nowrap">
              <b className="truncate text-[12.5px] font-semibold text-foreground">{group.label}</b>
              <span className="rounded-[5px] border border-edge bg-foreground/5 px-1.5 font-mono text-[11px] leading-4 text-muted-foreground">
                {group.folder}
              </span>
            </div>
            <div className="grid min-h-0 flex-1 grid-cols-2 gap-1 md:grid-cols-3 md:grid-rows-2">
              {group.tiles.map((tile, idx) => {
                const isLead = idx === 0;
                const style = tile.linked && tile.tone === 'calm'
                  ? LINKED_STYLE
                  : { ...TILE_TONE_STYLE[tile.tone], ...(tile.linked ? { borderStyle: 'dashed' as const } : {}) };
                return (
                  <div
                    key={tile.path}
                    data-drill-tile={tile.name}
                    data-linked={tile.linked ? 'true' : undefined}
                    className={cn(
                      'relative flex min-h-[60px] min-w-0 flex-col justify-end overflow-hidden rounded-[8px] border border-edge bg-card px-[9px] py-[7px]',
                      isLead && 'col-span-2 md:row-span-2',
                    )}
                    style={style}
                  >
                    {tile.tone !== 'calm' && (
                      <span
                        aria-hidden="true"
                        className="absolute top-[7px] right-2 size-[7px] rounded-full"
                        style={{ backgroundColor: TONE_DOT[tile.tone] }}
                      />
                    )}
                    <b className="break-words font-mono text-[12px] leading-4 font-medium text-foreground md:truncate md:whitespace-nowrap">
                      {tile.name}
                    </b>
                    {(isLead || tile.linked) && (
                      <small
                        className="mt-0.5 truncate text-[11.5px] leading-4 text-muted-foreground"
                        style={TILE_SUB_COLOR[tile.tone] ? { color: TILE_SUB_COLOR[tile.tone] } : undefined}
                      >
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

function PartDrillBody({ projectId, view, part, busyAction, onKeepAsIs }: {
  readonly projectId: string;
  readonly view: ArchitectureView;
  readonly part: ArchitecturePart;
  readonly busyAction: boolean;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}) {
  const files = filesForPart(view, part);
  const groups = folderGroupsOf(part, files);
  const steps = deriveFlowSteps(part, groups);
  const partFindings = view.findings.filter((finding) => finding.partId === part.id);
  const overview = part.overview && part.overview.trim() !== '' ? part.overview : part.summary;

  return (
    <div className="flex flex-col gap-6 tabular-nums">
      <p className="m-0 text-[14px] leading-[22px] text-muted-foreground">{overview}</p>
      <FlowCards steps={steps} />
      <FolderBentoGrid groups={groups} />
      <WorthFixingList
        projectId={projectId}
        findings={partFindings}
        busyAction={busyAction}
        onKeepAsIs={onKeepAsIs}
        variant="drill"
      />
    </div>
  );
}

function PartRail({ projectId, parts, selectedId }: {
  readonly projectId: string;
  readonly parts: readonly ArchitecturePart[];
  readonly selectedId: string;
}) {
  return (
    <Rail label="Parts" resize={{ width: 240, handle: null }}>
      {parts.map((item) => {
        const dotColor = TONE_DOT[item.tone];
        const indicator = item.troubleCount > 0 ? String(item.troubleCount) : item.watchCount > 0 ? String(item.watchCount) : 'Clean';
        return (
          <RailItem
            key={item.id}
            selected={item.id === selectedId}
            onClick={() => navigate(projectHref(projectId, 'architecture', { part: item.id }))}
          >
            <Icon name={partIconOf(item)} size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-[13px] leading-5 font-medium text-foreground">{item.name}</span>
            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
              <i aria-hidden="true" className="size-1.5 rounded-full" style={{ backgroundColor: dotColor }} />
              {indicator}
            </span>
          </RailItem>
        );
      })}
    </Rail>
  );
}

/**
 * `?part=<id>` subsystem drill-down: 2-pane `MasterDetail` (240px parts rail + detail pane) on desktop,
 * and `[←] <Part>` `DrillPage` push screen on mobile (`<= 767px`).
 */
export function ArchitecturePartDrill({ projectId, view, part, phone, notices, busyAction, onKeepAsIs }: ArchitecturePartDrillProps) {
  const backTo = projectHref(projectId, 'architecture');
  const folderChip = (
    <span className="rounded-[5px] border border-edge bg-foreground/5 px-1.5 font-mono text-[11px] leading-4 font-normal text-muted-foreground">
      {part.id}
    </span>
  );

  if (phone) {
    return (
      <DrillPage
        title={part.name}
        backLabel="All parts"
        backTo={backTo}
        below={notices == null ? undefined : <div className="flex flex-col gap-2 px-4 pt-3">{notices}</div>}
        header={(
          <div className="flex items-center gap-2 border-b border-hairline px-4 py-2.5">
            {folderChip}
            <StatusPill tone={part.tone} label={part.statusLabel} />
          </div>
        )}
      >
        <PartDrillBody
          projectId={projectId}
          view={view}
          part={part}
          busyAction={busyAction}
          onKeepAsIs={onKeepAsIs}
        />
      </DrillPage>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-background">
      <MasterDetail
        rail={<PartRail projectId={projectId} parts={view.parts} selectedId={part.id} />}
        detailHeader={(
          <DetailHeader
            className="px-0 pt-0 pb-0 md:px-0 md:pt-0"
            back={{ label: 'All parts', onBack: () => navigate(backTo) }}
            title={(
              <span className="flex items-center gap-2.5">
                <span>{part.name}</span>
                {folderChip}
              </span>
            )}
            badges={<StatusPill tone={part.tone} label={part.statusLabel} />}
          />
        )}
      >
        <PartDrillBody
          projectId={projectId}
          view={view}
          part={part}
          busyAction={busyAction}
          onKeepAsIs={onKeepAsIs}
        />
      </MasterDetail>
    </div>
  );
}
