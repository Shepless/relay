// Everything about the selected part: docked beside the map, floating over it at medium widths, a bottom sheet on phones.
import type { ReactNode } from 'react';
import { cn } from '../../ui/cn';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { Sheet } from '../relay/Templates';
import type { MapData } from './system-map-layout';
import { isOpenFinding, roleIconOf, StatusPill, type ArchitectureFinding, type ArchitectureView, type BlueprintRole } from './tone';
import { draftFindingFix } from './WorthFixingList';

type ArchitecturePattern = NonNullable<ArchitectureView['patterns']>[number];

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

const PATTERN_TAG: Readonly<Record<ArchitecturePattern['status'], { readonly label: string; readonly className: string; readonly icon: 'check' | 'triangle-alert' }>> = {
  good: { label: 'Solid', className: 'bg-success/13 text-success', icon: 'check' },
  mixed: { label: 'Drifting', className: 'bg-warning/13 text-warning', icon: 'triangle-alert' },
  rethink: { label: 'Worth rethinking', className: 'bg-destructive/13 text-destructive', icon: 'triangle-alert' },
};

const SEVERITY: Readonly<Record<ArchitectureFinding['severity'], { readonly dot: string; readonly label: string }>> = {
  trouble: { dot: 'bg-destructive', label: 'Trouble' },
  watch: { dot: 'bg-warning', label: 'Watch' },
  info: { dot: 'bg-info', label: 'Minor' },
};

interface PartDetailsProps {
  readonly projectId: string;
  readonly view: ArchitectureView;
  readonly data: MapData;
  readonly role: BlueprintRole;
  readonly onSelectPart: (id: string) => void;
  readonly onClose: () => void;
  readonly onOpenPattern: (id: string) => void;
  readonly onInspect: (findingKey: string) => void;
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

function Bounds({ title, items, muted }: { readonly title: string; readonly items: BlueprintRole['owns']; readonly muted?: boolean }) {
  if (items.length === 0) return null;
  return (
    <Section title={title}>
      <ul className={cn('m-0 flex list-none flex-col p-0 text-[12.5px] leading-[19px] max-md:text-[13.5px]', muted && 'text-muted-foreground')}>
        {items.map((item) => (
          <li key={`${item.label}:${item.detail ?? ''}`} className="flex gap-2">
            <span aria-hidden="true" className="text-muted-foreground">{muted ? '–' : '•'}</span>
            <span className="min-w-0 wrap-anywhere">{item.detail ? `${item.label}: ${item.detail}` : item.label}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

const CHIP = 'inline-flex min-h-6 max-w-full items-center gap-1.5 rounded-sm bg-foreground/6 px-1.5 text-[11.5px] leading-4';

function SubModules({ role }: { readonly role: BlueprintRole }) {
  if (!role.subModules?.length) return null;
  return (
    <Section title="Internal sub-modules" count="files">
      <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {role.subModules.map((sub) => (
          <li key={sub.name} title={sub.summary ?? sub.path} className={CHIP}>
            <span className="truncate">{sub.name}</span><span className="text-muted-foreground tabular-nums">{sub.fileCount}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

const ROW = 'flex min-h-7 w-full cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-[12.5px] transition-colors touch-row hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';

function Patterns({ patterns, onOpenPattern }: { readonly patterns: readonly ArchitecturePattern[]; readonly onOpenPattern: (id: string) => void }) {
  if (patterns.length === 0) return null;
  return (
    <Section title="Key interfaces & patterns">
      <div className="-mx-2 flex flex-col">
        {patterns.map((pattern) => {
          const tag = PATTERN_TAG[pattern.status];
          return (
            <button key={pattern.id} type="button" data-part-pattern={pattern.id} className={ROW} onClick={() => onOpenPattern(pattern.id)}>
              <span className="min-w-0 flex-1 truncate">{pattern.title}</span>
              <span className={cn('inline-flex h-5 shrink-0 items-center gap-1 rounded-full pr-2 pl-1.5 text-[11px] font-medium whitespace-nowrap', tag.className)}>
                <Icon name={tag.icon} size={12} />{tag.label}
              </span>
            </button>
          );
        })}
      </div>
    </Section>
  );
}

function Boundaries({ data, role, onSelectPart }: Pick<PartDetailsProps, 'data' | 'role' | 'onSelectPart'>) {
  const names = new Map(data.roles.map((each) => [each.id, each.name]));
  const flows = data.flows.filter((flow) => flow.fromRoleId === role.id || flow.toRoleId === role.id);
  if (flows.length === 0) return null;
  return (
    <Section title="Connected boundaries">
      <div className="flex flex-wrap gap-1.5">
        {flows.map((flow) => {
          const out = flow.fromRoleId === role.id;
          const other = out ? flow.toRoleId : flow.fromRoleId;
          return (
            <button
              key={flow.id} type="button" data-part-link={other} onClick={() => onSelectPart(other)}
              aria-label={`${out ? 'Connects to' : 'Used by'} ${names.get(other)}: ${flow.label}`}
              className={cn(CHIP, 'cursor-pointer touch-row hover:bg-foreground/12 focus-visible:outline-2 focus-visible:outline-primary')}
            >
              <Icon name={out ? 'arrow-up-right' : 'arrow-down-left'} size={12} className="shrink-0 text-muted-foreground" />
              <span className="truncate">{names.get(other)}</span><span className="truncate text-muted-foreground">{flow.label}</span>
            </button>
          );
        })}
      </div>
    </Section>
  );
}

function Issues({ projectId, findings, onInspect }: { readonly projectId: string; readonly findings: readonly ArchitectureFinding[]; readonly onInspect: (key: string) => void }) {
  return (
    <Section title="Issues in this part" count={findings.length}>
      {findings.length === 0 && <p className="m-0 text-[12.5px] text-muted-foreground">No open issues.</p>}
      <ul className="m-0 flex list-none flex-col p-0">
        {findings.map((finding) => (
          <li key={finding.key} data-part-finding={finding.key} className="flex gap-2.5 py-1">
            <span role="img" aria-label={SEVERITY[finding.severity].label} className={cn('mt-1.5 size-[7px] shrink-0 rounded-full', SEVERITY[finding.severity].dot)} />
            <div className="min-w-0 flex-1">
              <b className="line-clamp-2 text-[12.5px] leading-[18px] font-medium">{finding.why}</b>
              <div className="flex items-center gap-1">
                <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground" title={finding.path}>
                  {finding.path.split('/').pop()}{finding.quoteLine ? `:${finding.quoteLine}` : ''}
                </code>
                <Button variant="ghost" size="sm" onClick={() => onInspect(finding.key)}>Inspect</Button>
                <Button variant="ghost" size="sm" className="text-foreground" onClick={() => draftFindingFix(projectId, finding)}>{finding.actionLabel}</Button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function PartBody({ projectId, view, data, role, onSelectPart, onOpenPattern, onInspect }: Omit<PartDetailsProps, 'onClose'>) {
  const owns = ownershipOf(view, role);
  const findings = view.findings.filter((finding) => isOpenFinding(finding) && owns(finding.path, finding.partId));
  const patterns = (view.patterns ?? []).filter((pattern) => role.patternIds.includes(pattern.id) || [...pattern.files, ...pattern.driftingFiles].some((path) => owns(path)));
  return (
    <>
      <Bounds title="Owns" items={role.owns} />
      <Bounds title="Stays out of" items={role.staysOutOf} muted />
      <SubModules role={role} />
      <Patterns patterns={patterns} onOpenPattern={onOpenPattern} />
      <Boundaries data={data} role={role} onSelectPart={onSelectPart} />
      <Issues projectId={projectId} findings={findings} onInspect={onInspect} />
    </>
  );
}

const pathOf = (role: BlueprintRole): string => role.paths[0] ?? role.summary;

function PartStatusPill({ role }: { readonly role: BlueprintRole }) {
  return role.kind === 'external' ? null : <StatusPill tone={role.tone} label={role.statusLabel} />;
}

export function PartDetailsPanel(props: PartDetailsProps) {
  const { role, onClose } = props;
  const phone = useMediaQuery(BELOW_MD);
  if (phone) {
    return (
      <Sheet
        open kind="inspector" side="bottom" title={role.name} breadcrumb={pathOf(role)} badges={<PartStatusPill role={role} />}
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
          <code className="block truncate font-mono text-[11px] leading-4 text-muted-foreground">{pathOf(role)}</code>
        </div>
        <PartStatusPill role={role} />
        <IconButton icon="x" label="Close details" onClick={onClose} />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto"><PartBody {...props} /></div>
    </aside>
  );
}
