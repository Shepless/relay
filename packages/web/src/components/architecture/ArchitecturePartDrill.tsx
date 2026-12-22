import { Fragment, type ReactNode } from 'react';
import { navigate, projectHref } from '../../layouts/nav';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { DrillPage } from '../relay/Mobile';
import { FlatGroup, FlatList, FlatListRow } from '../relay/Panel';
import { DetailHeader, MasterDetail, Rail, RailItem } from '../relay/Templates';
import {
  isDashedRole, roleIconOf, StatusPill, TONE_DOT,
  type ArchitectureFileMetric, type ArchitecturePart, type ArchitectureFinding, type ArchitectureTone, type ArchitectureView, type BlueprintRole,
} from './tone';
import { conventionStatusOf, draftPatternReview } from './PatternsGrid';
import { WorthFixingList } from './WorthFixingList';

type ArchitecturePattern = NonNullable<ArchitectureView['patterns']>[number];
type RoleBound = BlueprintRole['owns'][number];
type FlowStep = BlueprintRole['flowSteps'][number];

interface ResolvedDrillTarget {
  readonly role: BlueprintRole;
  readonly part: ArchitecturePart | null;
  readonly roles: readonly BlueprintRole[];
}

interface ArchitecturePartDrillProps {
  readonly projectId: string;
  readonly view: ArchitectureView;
  readonly target: ResolvedDrillTarget;
  readonly phone: boolean;
  /** Failure/status notices; the phone drill replaces the page shell that shows them on desktop. */
  readonly notices?: ReactNode;
  readonly busyAction: boolean;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}

const STEP_BORDER: Readonly<Record<ArchitectureTone, string | undefined>> = {
  calm: undefined,
  watch: 'color-mix(in srgb, var(--warning) 50%, transparent)',
  trouble: 'color-mix(in srgb, var(--destructive) 55%, transparent)',
};
const MUTED_PILL_STYLE = { backgroundColor: 'color-mix(in srgb, var(--foreground) 5%, transparent)', color: 'var(--muted-foreground)' } as const;

const toneRank = (tone: ArchitectureTone): number => (tone === 'trouble' ? 2 : tone === 'watch' ? 1 : 0);
const cleanDir = (p: string): string => p.replace(/\/+$/, '');
const shortFileLabel = (filePath: string): string => filePath.split('/').filter(Boolean).slice(-2).join('/');
const isUnder = (filePath: string, dir: string): boolean => {
  const base = cleanDir(dir);
  return base !== '' && base !== '.' && (filePath === base || filePath.startsWith(`${base}/`));
};

function synthesizeRole(part: ArchitecturePart): BlueprintRole {
  const shared = /contract|shared|common|types/i.test(`${part.id} ${part.path}`);
  return {
    id: part.id, tierId: 'core', kind: shared ? 'shared' : 'internal', optional: false, name: part.name,
    summary: part.summary, ...(part.overview ? { overview: part.overview } : {}), paths: [part.path],
    owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: part.troubleCount,
    watchCount: part.watchCount, tone: part.tone, statusLabel: part.statusLabel, partId: part.id,
  };
}

/** Resolves `?part=<id>` against the AI's parts (including external/optional ones) and the scanned folders. */
export function resolveDrillTarget(view: ArchitectureView | null, id: string | null): ResolvedDrillTarget | null {
  if (view === null || !view.enabled || !view.hasSnapshot || id === null) return null;
  const roles = view.roles && view.roles.length > 0 ? view.roles : view.parts.map(synthesizeRole);
  const matched = roles.find((r) => r.id === id) ?? roles.find((r) => r.partId === id);
  if (matched) {
    const part = matched.partId ? (view.parts.find((p) => p.id === matched.partId) ?? null) : null;
    return { role: matched, part, roles };
  }
  const part = view.parts.find((p) => p.id === id);
  if (!part) return null;
  const role = synthesizeRole(part);
  return { role, part, roles: [...roles, role] };
}

/** The scanned part a path belongs to: parts can nest, so the deepest one wins, and `.` takes whatever is left. */
function owningPartId(view: ArchitectureView, path: string): string | null {
  let owner = view.parts.find((p) => p.path === '.') ?? null;
  for (const part of view.parts) {
    if (isUnder(path, part.path) && (owner === null || owner.path === '.' || part.path.length > owner.path.length)) owner = part;
  }
  return owner?.id ?? null;
}

/** Whether a path belongs to this part: the scanned part's own files when it claims all of it, plus any other paths it names. */
function ownershipOf(view: ArchitectureView, role: BlueprintRole, part: ArchitecturePart | null) {
  const wholePart = part !== null && (role.paths.length === 0 || role.paths.includes(part.path)) ? part : null;
  const otherPaths = role.paths.filter((dir) => dir !== wholePart?.path);
  return (path: string, partId?: string | null): boolean =>
    otherPaths.some((dir) => isUnder(path, dir))
    || (wholePart !== null && (partId ?? owningPartId(view, path)) === wholePart.id);
}

function keyFilesOf(view: ArchitectureView, owns: ReturnType<typeof ownershipOf>): readonly ArchitectureFileMetric[] {
  const byPath = new Map<string, ArchitectureFileMetric>();
  for (const part of view.parts) {
    for (const file of [...(part.keyFiles ?? []), ...part.topFiles]) if (owns(file.path, file.partId)) byPath.set(file.path, file);
  }
  return [...byPath.values()].sort((a, b) => toneRank(b.tone) - toneRank(a.tone) || b.failedBuilds - a.failedBuilds || b.lines - a.lines);
}

/** The conventions seen in this part's files. */
function patternsOf(view: ArchitectureView, owns: ReturnType<typeof ownershipOf>): readonly ArchitecturePattern[] {
  return (view.patterns ?? []).filter((p) => [...p.files, ...p.driftingFiles].some((path) => owns(path)));
}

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

function FlowCards({ steps }: { readonly steps: readonly FlowStep[] }) {
  if (steps.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <span className="relay-overline text-muted-foreground">How work moves through it</span>
      <div className="flex flex-col items-stretch lg:flex-row">
        {steps.map((step, idx) => {
          const tone = step.tone ?? 'calm';
          return (
            <Fragment key={`${step.order}-${step.title}`}>
              {idx > 0 && (
                <div aria-hidden="true" className="grid h-5 shrink-0 place-items-center text-foreground/42 lg:h-auto lg:w-6">
                  <Icon name="arrow-right" size={16} className="rotate-90 lg:rotate-0" />
                </div>
              )}
              <div data-flow-step={step.order} className="flex min-w-0 flex-1 flex-col gap-1.5 rounded-[12px] border border-edge bg-card p-3" style={STEP_BORDER[tone] ? { borderColor: STEP_BORDER[tone] } : undefined}>
                <div className="flex items-center gap-2 whitespace-nowrap">
                  <span className="grid size-5 shrink-0 place-items-center rounded-full bg-secondary text-[11px] font-semibold text-muted-foreground tabular-nums">{step.order}</span>
                  <b className="truncate text-[13px] font-semibold text-foreground">{step.title}</b>
                </div>
                <p className="m-0 flex-1 text-xs leading-[17px] text-muted-foreground">{step.summary}</p>
                {step.file && (
                  <span title={step.file} className={cn('w-fit max-w-full truncate rounded-[5px] border border-edge bg-foreground/[0.04] px-1.5 font-mono text-[11px] leading-4', tone === 'trouble' ? 'text-destructive' : 'text-muted-foreground')} style={tone === 'trouble' ? { borderColor: STEP_BORDER.trouble } : undefined}>
                    {shortFileLabel(step.file)}
                  </span>
                )}
              </div>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}

function ActivePatternsList({ projectId, patterns }: { readonly projectId: string; readonly patterns: readonly ArchitecturePattern[] }) {
  if (patterns.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <span className="relay-overline text-muted-foreground">Conventions active here</span>
      <ul aria-label="Conventions active here" className="m-0 list-none border-t border-hairline p-0">
        {patterns.map((pattern) => {
          const flagged = pattern.status !== 'good';
          const label = conventionStatusOf(pattern);
          return (
            <li key={pattern.id} data-role-pattern={pattern.id} className="flex flex-wrap items-center gap-2.5 border-b border-hairline px-2 py-2.5 text-[13px]">
              <Icon name={flagged ? 'triangle-alert' : 'circle-check'} size={14} className={flagged ? 'text-warning' : 'text-success'} />
              <span className="min-w-0 flex-1 truncate text-foreground">{pattern.title}</span>
              <span className={cn('shrink-0 text-xs whitespace-nowrap', flagged ? 'text-warning' : 'text-muted-foreground')}>{label}</span>
              {flagged && (
                <Button variant="ghost" size="sm" icon="sparkles" className="max-md:w-full" onClick={() => draftPatternReview(projectId, pattern)}>
                  Review draft with Lead
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function KeyFilesList({ files, showEdits, showRepairs }: {
  readonly files: readonly ArchitectureFileMetric[]; readonly showEdits: boolean; readonly showRepairs: boolean;
}) {
  if (files.length === 0) return null;
  return (
    <FlatGroup label="Key files" count={files.length} className="pt-0">
      <FlatList aria-label="Key files" className="border-t border-hairline md:mx-0">
        {files.map((file) => {
          const facts = [
            `${file.lines.toLocaleString('en-US')} ${file.lines === 1 ? 'line' : 'lines'}`,
            ...(showEdits ? [`${file.edits} ${file.edits === 1 ? 'edit' : 'edits'}`] : []),
            ...(showRepairs && file.failedBuilds > 0 ? [`${file.failedBuilds} ${file.failedBuilds === 1 ? 'repair' : 'repairs'}`] : []),
          ];
          return (
            <FlatListRow key={file.path} data-key-file={file.path} className="before:left-2 md:before:right-2 md:before:left-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-2 py-2.5">
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: TONE_DOT[file.tone] }} />
                <span className="min-w-0 flex-1 font-mono text-[12.5px] leading-[18px] break-all text-foreground" title={file.path}>{shortFileLabel(file.path)}</span>
                <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums max-md:w-full max-md:pl-5">{facts.join(' · ')}</span>
              </div>
            </FlatListRow>
          );
        })}
      </FlatList>
    </FlatGroup>
  );
}

function railCue(item: BlueprintRole): { readonly text: string; readonly color: string | null } {
  if (item.troubleCount > 0) return { text: String(item.troubleCount), color: TONE_DOT[item.tone] };
  if (item.watchCount > 0) return { text: String(item.watchCount), color: TONE_DOT[item.tone] };
  if (item.kind === 'external' && (/external/i.test(item.statusLabel) || !item.optional)) return { text: 'External', color: null };
  if (item.optional) return { text: 'Optional', color: null };
  return { text: 'Clean', color: TONE_DOT[item.tone] };
}

function PartRail({ projectId, roles, selectedId }: { readonly projectId: string; readonly roles: readonly BlueprintRole[]; readonly selectedId: string }) {
  return (
    <Rail label="Parts" resize={{ width: 240, handle: null }}>
      {roles.map((item) => {
        const cue = railCue(item);
        return (
          <RailItem key={item.id} selected={item.id === selectedId} onClick={() => navigate(projectHref(projectId, 'architecture', { part: item.id }))}>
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

function PartDrillBody({ projectId, view, target: { role, part }, busyAction, onKeepAsIs }: Omit<ArchitecturePartDrillProps, 'phone' | 'notices'>) {
  const owns = ownershipOf(view, role, part);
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
      <FlowCards steps={role.flowSteps} />
      <KeyFilesList files={keyFilesOf(view, owns)} showEdits={!view.historyUnavailable} showRepairs={view.hasBuildHistory === true} />
      <ActivePatternsList projectId={projectId} patterns={patternsOf(view, owns)} />
      <WorthFixingList projectId={projectId} findings={view.findings.filter((f) => owns(f.path, f.partId))} busyAction={busyAction} onKeepAsIs={onKeepAsIs} variant="drill" />
    </div>
  );
}

/** `?part=<id>` drill-down: 2-pane `MasterDetail` Parts rail on desktop, `DrillPage` push on mobile. */
export function ArchitecturePartDrill({ projectId, view, target, phone, notices, busyAction, onKeepAsIs }: ArchitecturePartDrillProps) {
  const { role, roles } = target;
  const backTo = projectHref(projectId, 'architecture');
  const pathText = role.paths[0] && role.kind !== 'external' ? role.paths[0] : null;
  const pathChip = pathText ? <span className="rounded-[5px] border border-edge bg-foreground/5 px-1.5 font-mono text-[11px] leading-4 font-normal text-muted-foreground">{pathText}</span> : null;
  const statusPill = isDashedRole(role) && role.tone === 'calm' ? (
    <span className="inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full px-[9px] text-[11.5px] font-medium whitespace-nowrap" style={MUTED_PILL_STYLE}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-foreground/40" />{role.statusLabel}
    </span>
  ) : <StatusPill tone={role.tone} label={role.statusLabel} />;
  const body = <PartDrillBody projectId={projectId} view={view} target={target} busyAction={busyAction} onKeepAsIs={onKeepAsIs} />;
  if (phone) {
    return (
      <DrillPage
        title={role.name} backLabel="Architecture" backTo={backTo}
        below={notices == null ? undefined : <div className="flex flex-col gap-2 px-4 pt-3">{notices}</div>}
        header={<div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-2.5">{pathChip}{statusPill}</div>}
      >{body}</DrillPage>
    );
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-background">
      <MasterDetail
        rail={<PartRail projectId={projectId} roles={roles} selectedId={role.id} />}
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
