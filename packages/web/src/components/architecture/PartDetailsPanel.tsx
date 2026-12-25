// Everything about the selected part: docked beside the map, floating over it at medium widths, a bottom sheet on phones.
import { Fragment, type ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { Sheet } from '../relay/Templates';
import type { MapData } from './system-map-data';
import { draftFindingFix } from './IssuesTab';
import { PathLink, type OpenFile } from './PathLink';
import { TechnicalDetails } from './TechnicalDetails';
import { isOpenFinding, PartHealth, PatternTag, roleIconOf, SEVERITY, StatusPill, type ArchitectureFinding, type ArchitecturePattern, type ArchitectureView, type BlueprintRole } from './tone';

const cleanDir = (p: string): string => p.replace(/\/+$/, '');
const isUnder = (filePath: string, dir: string): boolean => {
  const base = cleanDir(dir);
  return base !== '' && base !== '.' && (filePath === base || filePath.startsWith(`${base}/`));
};

/** The scanned part a path belongs to: parts can nest, so the deepest one wins, and `.` takes whatever is left. */
function owningPartId(view: ArchitectureView, path: string): string | null {
  let owner = view.parts.find((part) => part.path === '.') ?? null;
  for (const part of view.parts) {
    if (isUnder(path, part.path) && (owner === null || owner.path === '.' || part.path.length > owner.path.length)) owner = part;
  }
  return owner?.id ?? null;
}

/** Whether a path belongs to this part: the scanned part's own files when it claims all of it, plus any other paths it names. */
function ownershipOf(view: ArchitectureView, role: BlueprintRole) {
  const part = view.parts.find((each) => each.id === role.partId) ?? null;
  const wholePart = part !== null && (role.paths.length === 0 || role.paths.includes(part.path)) ? part : null;
  const otherPaths = role.paths.filter((dir) => dir !== wholePart?.path);
  return (path: string, partId?: string | null): boolean =>
    otherPaths.some((dir) => isUnder(path, dir))
    || (wholePart !== null && (partId ?? owningPartId(view, path)) === wholePart.id);
}

interface PartDetailsProps {
  readonly projectId: string;
  readonly view: ArchitectureView;
  readonly data: MapData;
  readonly role: BlueprintRole;
  readonly onSelectPart: (id: string) => void;
  readonly onClose: () => void;
  readonly onOpenPattern: (id: string) => void;
  readonly onInspect: (findingKey: string) => void;
  readonly onOpenFile?: OpenFile | undefined;
}

function Section({ title, count, children }: { readonly title: string; readonly count?: ReactNode; readonly children: ReactNode }) {
  return (
    <section aria-label={title} className="border-b border-edge px-4 py-2.5 max-md:py-3">
      <h4 className="m-0 mb-1.5 flex items-center gap-1.5 text-[11px] leading-4 font-semibold text-muted-foreground">
        {title}{count != null && <span className="font-normal tabular-nums">{count}</span>}
      </h4>
      {children}
    </section>
  );
}

const PROSE = 'm-0 text-[12.5px] leading-[19px] wrap-anywhere max-md:text-[13.5px]';

function Bullets({ items, muted }: { readonly items: BlueprintRole['owns']; readonly muted?: boolean }) {
  return (
    <ul className={cn(PROSE, 'flex list-none flex-col p-0', muted && 'text-muted-foreground')}>
      {items.map((item) => (
        <li key={`${item.label}:${item.detail ?? ''}`} className="flex gap-2">
          <span aria-hidden="true" className="text-muted-foreground">{muted ? '–' : '•'}</span>
          <span className="min-w-0">{item.detail ? `${item.label}: ${item.detail}` : item.label}</span>
        </li>
      ))}
    </ul>
  );
}

function About({ role }: { readonly role: BlueprintRole }) {
  return (
    <>
      <Section title="What it does">
        <p className={PROSE}>{role.overview || role.summary}</p>
        {role.owns.length > 0 && <Bullets items={role.owns} />}
      </Section>
      {role.staysOutOf.length > 0 && <Section title="Stays out of"><Bullets items={role.staysOutOf} muted /></Section>}
    </>
  );
}

const ROW = 'flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-[12.5px] transition-colors touch-row hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';

function Patterns({ patterns, onOpenPattern }: { readonly patterns: readonly ArchitecturePattern[]; readonly onOpenPattern: (id: string) => void }) {
  if (patterns.length === 0) return null;
  return (
    <Section title="Key patterns">
      <div className="-mx-2 flex flex-col">
        {patterns.map((pattern) => (
          <button key={pattern.id} type="button" data-part-pattern={pattern.id} className={ROW} onClick={() => onOpenPattern(pattern.id)}>
            <span className="min-w-0 flex-1 truncate">{pattern.title}</span>
            <PatternTag status={pattern.status} />
          </button>
        ))}
      </div>
    </Section>
  );
}

function Connections({ data, role, onSelectPart }: Pick<PartDetailsProps, 'data' | 'role' | 'onSelectPart'>) {
  const roles = new Map(data.roles.map((each) => [each.id, each]));
  const flows = data.flows.filter((flow) => flow.fromRoleId === role.id || flow.toRoleId === role.id);
  if (flows.length === 0) return null;
  return (
    <Section title="Connects to">
      <div className="-mx-2 flex flex-col">
        {flows.map((flow) => {
          const out = flow.fromRoleId === role.id;
          const other = roles.get(out ? flow.toRoleId : flow.fromRoleId)!;
          return (
            <button
              key={flow.id} type="button" data-part-link={other.id} onClick={() => onSelectPart(other.id)} className={cn(ROW, 'py-1')}
              aria-label={`${out ? 'Connects to' : 'Used by'} ${other.name}: ${flow.label}`}
            >
              <Icon name={roleIconOf(other)} size={16} className="shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-1 flex-col">
                <b className="truncate font-medium">{other.name}</b>
                <span className="truncate text-xs text-muted-foreground">{flow.label}</span>
              </span>
              <Icon name="chevron-right" size={14} className="shrink-0 text-muted-foreground" />
            </button>
          );
        })}
      </div>
    </Section>
  );
}

const TONE_OF = { trouble: 'trouble', watch: 'watch', info: 'calm' } as const;

function Issues({ projectId, findings, onInspect }: { readonly projectId: string; readonly findings: readonly ArchitectureFinding[]; readonly onInspect: (key: string) => void }) {
  return (
    <Section title="Open issues here" count={findings.length || undefined}>
      {findings.length === 0 && <p className="m-0 text-[12.5px] text-muted-foreground">No open issues.</p>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {findings.map((finding) => (
          <li key={finding.key} data-part-finding={finding.key}>
            <p className={PROSE}>{finding.why}</p>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <StatusPill tone={TONE_OF[finding.severity]} label={SEVERITY[finding.severity].label} className="mr-auto h-[18px]!" />
              <Button variant="ghost" size="sm" onClick={() => onInspect(finding.key)}>See details</Button>
              <Button variant="ghost" size="sm" className="text-foreground" onClick={() => draftFindingFix(projectId, finding)}>{finding.actionLabel}</Button>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** The exact evidence, folded away: folders, file counts, main areas and where each issue is. */
function Evidence({ view, role, findings, onOpenFile }: {
  readonly view: ArchitectureView; readonly role: BlueprintRole; readonly findings: readonly ArchitectureFinding[];
  readonly onOpenFile: OpenFile | undefined;
}) {
  const fileCount = view.parts.find((part) => part.id === role.partId)?.fileCount;
  const areas = (role.subModules ?? []).map(({ name, path, fileCount: files }) => (
    <span key={name} className="flex max-w-full items-center gap-1.5">
      {path === undefined ? name : <PathLink path={path} label={name} onOpen={onOpenFile} />}
      <span>({files})</span>
    </span>
  ));
  const facts: [term: string, values: ReactNode[]][] = [
    ['Folder', role.paths.map((path) => <PathLink key={path} path={path} onOpen={onOpenFile} />)],
    ['Files', fileCount === undefined ? [] : [fileCount]],
    ['Main areas', areas],
    ['Issue files', findings.map(({ key, path, quoteLine }) => <PathLink key={key} path={path} line={quoteLine} onOpen={onOpenFile} />)],
  ];
  const shown = facts.filter(([, values]) => values.length > 0);
  if (shown.length === 0) return null;
  return (
    <div className="px-4 py-2">
      <TechnicalDetails>
        <dl className="m-0 grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 gap-y-1">
          {shown.map(([term, values]) => (
            <Fragment key={term}>
              <dt className="text-xs text-muted-foreground">{term}</dt>
              <dd className="m-0 flex min-w-0 flex-col items-start font-mono text-[11.5px] leading-[18px] wrap-anywhere">{values}</dd>
            </Fragment>
          ))}
        </dl>
      </TechnicalDetails>
    </div>
  );
}

function PartBody({ projectId, view, data, role, onSelectPart, onOpenPattern, onInspect, onOpenFile }: Omit<PartDetailsProps, 'onClose'>) {
  const owns = ownershipOf(view, role);
  const findings = view.findings.filter((finding) => isOpenFinding(finding) && owns(finding.path, finding.partId));
  const patterns = (view.patterns ?? []).filter((pattern) => role.patternIds.includes(pattern.id) || [...pattern.files, ...pattern.driftingFiles].some((path) => owns(path)));
  return (
    <>
      <About role={role} />
      <Connections data={data} role={role} onSelectPart={onSelectPart} />
      <Patterns patterns={patterns} onOpenPattern={onOpenPattern} />
      <Issues projectId={projectId} findings={findings} onInspect={onInspect} />
      <Evidence view={view} role={role} findings={findings} onOpenFile={onOpenFile} />
    </>
  );
}

/** Which layer of the map a part belongs to, in the map's own words. */
function layerOf({ tiers }: MapData, role: BlueprintRole): string {
  if (role.kind === 'external') return 'External services';
  if (role.kind === 'shared') return 'Behind the scenes';
  return tiers.find((tier) => tier.id === role.tierId)?.label ?? '';
}

export function PartDetailsPanel(props: PartDetailsProps) {
  const { role, data, onClose } = props;
  const layer = layerOf(data, role);
  const phone = useMediaQuery(BELOW_MD);
  if (phone) {
    return (
      <Sheet
        open kind="inspector" side="bottom" title={role.name} breadcrumb={layer} badges={<PartHealth role={role} />}
        onOpenChange={(open) => { if (!open) onClose(); }} className="h-[82dvh]"
      >
        <PartBody {...props} />
      </Sheet>
    );
  }
  return (
    <aside aria-label={`${role.name} details`} className="absolute inset-y-0 right-0 z-10 flex min-h-0 w-90 flex-col border-l border-hairline bg-card shadow-[var(--shadow-glass)] min-[1240px]:static min-[1240px]:shadow-none">
      <header className="flex shrink-0 items-center gap-2.5 border-b border-hairline py-2 pr-2 pl-4">
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-foreground/6"><Icon name={roleIconOf(role)} size={16} /></span>
        <div className="min-w-0 flex-1">
          <h3 className="m-0 truncate text-sm leading-[18px] font-semibold">{role.name}</h3>
          <span className="block truncate text-xs leading-4 text-muted-foreground">{layer}</span>
        </div>
        <PartHealth role={role} />
        <IconButton icon="x" label="Close details" onClick={onClose} />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto"><PartBody {...props} /></div>
    </aside>
  );
}
