// Detail views and shared row/form components for the System Architecture inspector.
import {
  CONCERN_STATE_META,
  FINDING_CATEGORY_META,
  formatUsageSummary,
  type ArchifyBox,
  type ArchifyConcernView,
  type ArchifyDiagramView,
  type ArchifyFinding,
  type ArchifyRoute,
  type ArchifyTargetRef,
} from '@relay-v3/contract';
import { useState } from 'react';
import { cn } from '../../ui/cn';
import { Input } from '../../ui/input';
import { Textarea } from '../../ui/textarea';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';
import { Icon, type IconName } from '../relay/Icon';
import { FlatList, FlatListRow, PanelHeader, PanelSection, SurfacePanel } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { PathLink, type OpenFile } from './PathLink';
import type { useArchifyFindings } from './use-archify';

const SEVERITY_STYLE: Readonly<Record<ArchifyFinding['severity'], { readonly icon: IconName; readonly tone: string }>> = {
  error: { icon: 'octagon-x', tone: 'text-destructive' },
  warning: { icon: 'triangle-alert', tone: 'text-warning' },
  info: { icon: 'circle-alert', tone: 'text-info' },
};

export const CONCERN_BADGE_TONE: Readonly<Record<'ok' | 'warn' | 'err', string>> = {
  ok: 'border-edge text-muted-foreground',
  warn: 'border-warning/40 bg-warning/15 text-warning',
  err: 'border-destructive/40 bg-destructive/15 text-destructive',
};

const IGNORE_DURATION_TABS = [
  { value: 'until', label: 'Until date' },
  { value: 'forever', label: 'Forever' },
] as const;

const EXPLAIN_LOCKED_TITLE = 'Available once the scan finishes';
const explainTitle = (disabled?: boolean): string | undefined => (disabled ? EXPLAIN_LOCKED_TITLE : undefined);

function defaultReturnDate(): string {
  return new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
}

function IgnoreForm({
  finding,
  onSubmit,
}: {
  readonly finding: ArchifyFinding;
  readonly onSubmit: (findingId: string, reason: string, expiresOn: string | null) => Promise<void>;
}) {
  const [mode, setMode] = useState<'until' | 'forever'>('until');
  const [reason, setReason] = useState('');
  const [expiresOn, setExpiresOn] = useState(defaultReturnDate);
  const [busy, setBusy] = useState(false);
  const dateValid = mode === 'forever' || (/^\d{4}-\d{2}-\d{2}$/.test(expiresOn) && Date.parse(`${expiresOn}T00:00:00Z`) > Date.now());
  const valid = reason.trim().length > 0 && dateValid;

  return (
    <SurfacePanel flush className="mt-2">
      <form
        className="divide-y divide-hairline"
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || busy) return;
          setBusy(true);
          void onSubmit(finding.id, reason.trim(), mode === 'forever' ? null : expiresOn).finally(() => setBusy(false));
        }}
      >
        <div className="space-y-3 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">Duration</span>
            <SegmentedControl
              aria-label="Ignore duration"
              size="sm"
              items={IGNORE_DURATION_TABS}
              value={mode}
              onValueChange={(next) => setMode(next as 'until' | 'forever')}
            />
          </div>
          <label className="block space-y-1.5 text-xs">
            <span className="font-medium text-muted-foreground">Why ignore this?</span>
            <Textarea
              required
              maxLength={240}
              rows={2}
              placeholder={mode === 'forever' ? 'e.g. Intentional complexity in core parser' : 'e.g. Scheduled for cleanup in next release'}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          {mode === 'until' && (
            <label className="block space-y-1.5 text-xs">
              <span className="font-medium text-muted-foreground">Revisit on (UTC date)</span>
              <Input required type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />
            </label>
          )}
        </div>
        <div className="flex items-center justify-end bg-background/40 px-3.5 py-2.5">
          <Button type="submit" size="sm" disabled={!valid || busy} loading={busy}>
            {mode === 'forever' ? 'Ignore forever' : 'Confirm ignore'}
          </Button>
        </div>
      </form>
    </SurfacePanel>
  );
}

export function FindingRow({
  finding,
  onSelect,
}: {
  readonly finding: ArchifyFinding;
  readonly onSelect: (f: ArchifyFinding) => void;
}) {
  const style = SEVERITY_STYLE[finding.severity];
  const label = FINDING_CATEGORY_META[finding.category].label;
  return (
    <FlatListRow>
      <button
        type="button"
        onClick={() => onSelect(finding)}
        className="group flex min-h-12 w-full cursor-pointer items-start gap-2.5 px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
      >
        <Icon name={style.icon} size={14} className={cn('mt-0.5 shrink-0', style.tone)} />
        <div className="min-w-0 flex-1 space-y-0.5">
          <span className="block text-[13px] leading-[18px] font-medium text-foreground wrap-anywhere">{finding.title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {label}
            {finding.where[0] ? ` · ${finding.where[0].file}:${finding.where[0].line}` : ''}
          </span>
        </div>
        <Icon name="chevron-right" size={14} className="mt-0.5 shrink-0 text-muted-foreground/0 transition-colors group-hover:text-muted-foreground" />
      </button>
    </FlatListRow>
  );
}

export function FindingDetailView({
  finding,
  explainDisabled,
  onBack,
  onOpenFile,
  onExplain,
  onAskLead,
  onProtect,
  onIgnoreFinding,
  onReopenFinding,
}: {
  readonly finding: ArchifyFinding;
  readonly explainDisabled?: boolean | undefined;
  readonly onBack: () => void;
  readonly onOpenFile: OpenFile;
  readonly onExplain: (question: string, target: ArchifyTargetRef) => void;
  readonly onAskLead: (draft: string) => void;
  readonly onProtect: (job: string, path: string) => void;
  readonly onIgnoreFinding: (findingId: string, reason: string, expiresOn: string | null) => Promise<void>;
  readonly onReopenFinding: (findingId: string) => Promise<void>;
}) {
  const style = SEVERITY_STYLE[finding.severity];
  const meta = FINDING_CATEGORY_META[finding.category];
  const loc = finding.where[0];
  const leadDraft = [
    `Fix the architecture finding "${finding.title}"${loc ? ` (${loc.file}:${loc.line})` : ''}.`,
    `Type: ${meta.label}.`,
    `What's happening: ${finding.summary}`,
    `How to fix: ${finding.howToFix}`,
  ].join('\n');

  return (
    <div className="flex min-h-0 flex-col">
      <PanelHeader
        leading={<Button size="sm" variant="ghost" icon="arrow-left" onClick={onBack}>Back</Button>}
        actions={finding.status === 'ignored' ? <Badge>Ignored</Badge> : undefined}
      />
      <div className="space-y-5 p-4">
        <header className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Icon name={style.icon} size={14} className={style.tone} />
            <span className="text-xs font-medium text-muted-foreground">{meta.label}</span>
          </div>
          <h3 className="m-0 text-sm font-semibold leading-snug text-foreground wrap-anywhere">{finding.title}</h3>
        </header>

        <PanelSection title="What's happening">
          <p className="m-0 text-xs leading-relaxed text-foreground/90 wrap-anywhere">{finding.summary}</p>
        </PanelSection>

        {(finding.whyItMatters || meta.defaultWhy) && (
          <PanelSection title="Why it matters">
            <p className="m-0 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
              {finding.whyItMatters ?? meta.defaultWhy}
            </p>
          </PanelSection>
        )}

        {finding.where.length > 0 && (
          <PanelSection title="Where in code" variant="inset">
            <div className="space-y-1.5">
              {finding.where.map((w, i) => (
                <div key={`${w.file}:${w.line}:${i}`}>
                  <PathLink path={w.file} line={w.line} onOpen={onOpenFile} />
                </div>
              ))}
            </div>
          </PanelSection>
        )}

        <PanelSection title="How to fix">
          <p className="m-0 text-xs leading-relaxed text-foreground/90 wrap-anywhere">{finding.howToFix}</p>
          {finding.verify && (
            <p className="m-0 mt-1.5 text-xs text-muted-foreground wrap-anywhere">Verify: {finding.verify}</p>
          )}
        </PanelSection>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="primary"
            icon="sparkles"
            disabled={explainDisabled}
            title={explainTitle(explainDisabled)}
            onClick={() => onExplain(`Explain "${finding.title}" and how to fix it safely.`, { kind: 'finding', id: finding.id })}
          >
            Chat About This
          </Button>
          <Button size="sm" icon="message-square" onClick={() => onAskLead(leadDraft)}>
            Ask Lead to fix
          </Button>
          {finding.proposal && (
            <Button size="sm" icon="shield" onClick={() => onProtect(finding.proposal!.job, finding.proposal!.path)}>
              Protect this area
            </Button>
          )}
        </div>

        <div className="border-t border-hairline pt-4">
          {finding.status === 'ignored' ? (
            <SurfacePanel aria-label="Ignored status" flush>
              <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <Icon name="eye-off" size={14} className="shrink-0 text-muted-foreground" />
                  <span className="truncate text-xs font-medium text-foreground">
                    {finding.expiresAt === null
                      ? 'Ignored forever'
                      : `Ignored until ${new Date(finding.expiresAt).toISOString().slice(0, 10)}`}
                  </span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="rotate-ccw"
                  onClick={() => void onReopenFinding(finding.id).then(onBack)}
                >
                  Reopen finding
                </Button>
              </div>
              {finding.ignoreReason && (
                <div className="border-t border-hairline bg-background/40 px-3.5 py-2.5">
                  <p className="m-0 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
                    {finding.ignoreReason}
                  </p>
                </div>
              )}
            </SurfacePanel>
          ) : (
            <details className="text-xs">
              <summary className="min-h-9 cursor-pointer py-1.5 font-medium text-muted-foreground hover:text-foreground">
                Ignore finding
              </summary>
              <IgnoreForm finding={finding} onSubmit={(id, reason, expiresOn) => onIgnoreFinding(id, reason, expiresOn).then(onBack)} />
            </details>
          )}
        </div>
      </div>
    </div>
  );
}

export function ConcernDetailView({
  concern,
  diagram,
  explainDisabled,
  onBack,
  onShowArea,
  onSelectBox,
  onOpenFile,
  onExplain,
  onAskLead,
}: {
  readonly concern: ArchifyConcernView;
  readonly diagram: ArchifyDiagramView;
  readonly explainDisabled?: boolean | undefined;
  readonly onBack: () => void;
  readonly onShowArea: (areaId: string) => void;
  readonly onSelectBox: (box: ArchifyBox) => void;
  readonly onOpenFile: OpenFile;
  readonly onExplain: (q: string, target: ArchifyTargetRef) => void;
  readonly onAskLead: (draft: string) => void;
}) {
  const meta = CONCERN_STATE_META[concern.state];
  const boxById = new Map(diagram.boxes.map((b) => [b.id, b]));
  const otherById = new Map((diagram.otherAreas ?? []).map((area) => [area.id, area]));
  const participants = concern.participatingBoxIds.flatMap((id) => {
    const box = boxById.get(id);
    if (box) return [{ id, label: box.label, open: () => onSelectBox(box) }];
    const other = otherById.get(id);
    return other ? [{ id, label: other.label, open: () => onShowArea(id) }] : [];
  });

  return (
    <div className="flex min-h-0 flex-col">
      <PanelHeader
        leading={<Button size="sm" variant="ghost" icon="arrow-left" onClick={onBack}>All concerns</Button>}
        actions={<Badge className={cn('border', CONCERN_BADGE_TONE[meta.tone])}>{meta.label}</Badge>}
      />
      <div className="space-y-5 p-4">
        <header className="space-y-1">
          <h3 className="m-0 text-[15px] leading-5 font-semibold tracking-tight text-foreground wrap-anywhere">{concern.label}</h3>
          <p className="m-0 text-xs text-muted-foreground">{meta.description}</p>
        </header>

        <PanelSection title="Summary">
          <p className="m-0 text-xs leading-relaxed text-foreground/90 wrap-anywhere">{concern.summary}</p>
        </PanelSection>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="primary"
            icon="sparkles"
            disabled={explainDisabled}
            title={explainTitle(explainDisabled)}
            onClick={() => onExplain(`How is "${concern.label}" handled across the codebase, and where is it split or bypassed?`, { kind: 'concern', id: concern.id })}
          >
            Chat About This
          </Button>
          {concern.state !== 'one_owner' && (
            <Button
              size="sm"
              icon="message-square"
              onClick={() => onAskLead(`Consolidate the cross-cutting concern "${concern.label}" (${meta.label}): ${concern.summary}`)}
            >
              Ask Lead to fix
            </Button>
          )}
        </div>

        {participants.length > 0 && (
          <PanelSection title="Modules involved" count={participants.length}>
            <FlatList aria-label="Modules involved">
              {participants.map((box) => (
                <FlatListRow key={box.id}>
                  <button
                    type="button"
                    onClick={box.open}
                    className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left text-xs text-foreground"
                  >
                    <span className="truncate font-medium">{box.label}</span>
                    {concern.ownerBoxIds.includes(box.id) && <Badge variant="outline">Owner</Badge>}
                  </button>
                </FlatListRow>
              ))}
            </FlatList>
          </PanelSection>
        )}

        {concern.where.length > 0 && (
          <PanelSection title="Where in code" count={concern.where.length} variant="inset">
            <div className="space-y-1.5">
              {concern.where.map((w, i) => (
                <div key={`${w.file}:${w.line}:${i}`}>
                  <PathLink path={w.file} line={w.line} onOpen={onOpenFile} />
                </div>
              ))}
            </div>
          </PanelSection>
        )}
      </div>
    </div>
  );
}

function BoxFilesSection({ box, onOpenFile }: { readonly box: ArchifyBox; readonly onOpenFile: OpenFile }) {
  const entries = box.entryFiles ?? [];
  const entrySet = new Set(entries);
  const otherFiles = box.files.filter((f) => !entrySet.has(f));
  return (
    <>
      {entries.length > 0 && (
        <PanelSection title="Entry points" count={entries.length} variant="inset">
          <div className="space-y-1.5">
            {entries.slice(0, 6).map((file) => (
              <div key={file}><PathLink path={file} onOpen={onOpenFile} /></div>
            ))}
          </div>
        </PanelSection>
      )}
      <PanelSection title="Files" count={box.fileCount} variant="inset">
        <div className="space-y-1.5">
          {otherFiles.slice(0, 12).map((file) => (
            <div key={file}><PathLink path={file} onOpen={onOpenFile} /></div>
          ))}
          {box.fileCount > 12 && (
            <p className="m-0 pt-1 text-[11px] text-muted-foreground">Showing sample of {box.fileCount} files.</p>
          )}
        </div>
      </PanelSection>
    </>
  );
}

function BoxDependenciesSection({
  box,
  diagram,
  onSelectEdge,
}: {
  readonly box: ArchifyBox;
  readonly diagram: ArchifyDiagramView;
  readonly onSelectEdge: (r: ArchifyRoute) => void;
}) {
  const incoming = diagram.routes.filter((r) => r.to === box.id);
  const outgoing = diagram.routes.filter((r) => r.from === box.id);
  const labelOf = (id: string) => diagram.boxes.find((b) => b.id === id)?.label ?? id;
  return (
    <PanelSection title="Dependencies" count={incoming.length + outgoing.length}>
      {incoming.length === 0 && outgoing.length === 0 ? (
        <p className="m-0 text-xs text-muted-foreground">No visible dependencies in this view.</p>
      ) : (
        <FlatList aria-label="Module dependencies">
          {outgoing.map((r) => (
            <FlatListRow key={r.id}>
              <button
                type="button"
                onClick={() => onSelectEdge(r)}
                className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left text-xs text-foreground"
              >
                <span className="truncate">→ {labelOf(r.to)}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{r.weight}</span>
              </button>
            </FlatListRow>
          ))}
          {incoming.map((r) => (
            <FlatListRow key={r.id}>
              <button
                type="button"
                onClick={() => onSelectEdge(r)}
                className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left text-xs text-foreground"
              >
                <span className="truncate">← {labelOf(r.from)}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{r.weight}</span>
              </button>
            </FlatListRow>
          ))}
        </FlatList>
      )}
    </PanelSection>
  );
}

export function BoxDetailView({
  box,
  diagram,
  findings,
  explainDisabled,
  onClearSelection,
  onDrillInto,
  onSelectEdge,
  onSelectFinding,
  onFocusBox,
  onOpenFile,
  onExplain,
  onAskLead,
  onProtect,
}: {
  readonly box: ArchifyBox;
  readonly diagram: ArchifyDiagramView;
  readonly findings: ReturnType<typeof useArchifyFindings>;
  readonly explainDisabled?: boolean | undefined;
  readonly onClearSelection: () => void;
  readonly onDrillInto: (box: ArchifyBox) => void;
  readonly onSelectEdge: (route: ArchifyRoute) => void;
  readonly onSelectFinding: (finding: ArchifyFinding | null) => void;
  readonly onFocusBox: (boxId: string) => void;
  readonly onOpenFile: OpenFile;
  readonly onExplain: (question: string, target: ArchifyTargetRef) => void;
  readonly onAskLead: (draft: string) => void;
  readonly onProtect: (job: string, path: string) => void;
}) {
  return (
    <div className="flex min-h-0 flex-col">
      <PanelHeader
        leading={<Button size="sm" variant="ghost" icon="arrow-left" onClick={onClearSelection}>All findings</Button>}
        actions={<Badge variant="outline">{box.layer}</Badge>}
      />
      <div className="space-y-5 p-4">
        <header className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 text-[15px] leading-5 font-semibold tracking-tight text-foreground wrap-anywhere">{box.label}</h3>
            {box.uncovered && <Badge className="border border-warning/40 bg-warning/15 text-warning">No owner</Badge>}
            {box.cohesion && box.cohesion !== 'clean' && (
              <Badge className="border border-warning/40 bg-warning/15 text-warning">Mixed jobs</Badge>
            )}
          </div>
          {box.plainRole && <p className="m-0 text-xs leading-relaxed text-foreground/90">{box.plainRole}</p>}
          <p className="m-0 text-xs tabular-nums text-muted-foreground">
            {box.fileCount} {box.fileCount === 1 ? 'file' : 'files'} · {box.loc.toLocaleString()} lines · {formatUsageSummary(box.fanIn, box.fanOut)}
          </p>
          <code className="block truncate text-[11px] text-muted-foreground">{box.path}</code>
        </header>

        <div className="grid grid-cols-2 gap-2">
          <Button
            size="sm"
            variant="primary"
            icon="sparkles"
            disabled={explainDisabled}
            title={explainTitle(explainDisabled)}
            className={cn('w-full justify-center', (box.childCount ?? 0) === 0 && 'col-span-2')}
            onClick={() => onExplain(`Explain the role, internal structure, and dependencies of ${box.label}.`, { kind: 'box', id: box.id })}
          >
            Chat About This
          </Button>
          {(box.childCount ?? 0) > 0 && (
            <Button size="sm" icon="layers" className="w-full justify-center" onClick={() => onDrillInto(box)}>
              View modules
            </Button>
          )}
          <Button size="sm" icon="list-filter" className="w-full justify-center" onClick={() => onFocusBox(box.id)}>
            Isolate on map
          </Button>
          <Button
            size="sm"
            icon="message-square"
            className="w-full justify-center"
            onClick={() => onAskLead(`Review architecture issues in ${box.label} (${box.path}) and propose a clean refactoring plan.`)}
          >
            Ask Lead
          </Button>
          {box.uncovered && (
            <Button
              size="sm"
              icon="shield"
              className="col-span-2 w-full justify-center"
              onClick={() => onProtect(`Owns ${box.label}`, box.path)}
            >
              Protect this area
            </Button>
          )}
        </div>

        <PanelSection title="Findings in this area" count={findings.total}>
          {findings.items.length === 0 ? (
            <p className="m-0 text-xs text-muted-foreground">No open findings in this module.</p>
          ) : (
            <FlatList aria-label="Module findings">
              {findings.items.map((f) => <FindingRow key={f.id} finding={f} onSelect={onSelectFinding} />)}
            </FlatList>
          )}
        </PanelSection>

        <BoxDependenciesSection box={box} diagram={diagram} onSelectEdge={onSelectEdge} />
        <BoxFilesSection box={box} onOpenFile={onOpenFile} />
      </div>
    </div>
  );
}

function edgeKindLabel(kind: ArchifyRoute['kind']): string {
  if (kind === 'boundary') return 'Boundary violation';
  if (kind === 'import_cycle') return 'Circular import';
  if (kind === 'cycle') return 'Circular dependency';
  if (kind === 'stable_violation') return 'Core depends on feature';
  return 'Dependency';
}

export function EdgeDetailView({
  edge,
  diagram,
  explainDisabled,
  onClearSelection,
  onOpenFile,
  onExplain,
  onAskLead,
}: {
  readonly edge: ArchifyRoute;
  readonly diagram: ArchifyDiagramView;
  readonly explainDisabled?: boolean | undefined;
  readonly onClearSelection: () => void;
  readonly onOpenFile: OpenFile;
  readonly onExplain: (question: string, target: ArchifyTargetRef) => void;
  readonly onAskLead: (draft: string) => void;
}) {
  const fromBox = diagram.boxes.find((b) => b.id === edge.from);
  const toBox = diagram.boxes.find((b) => b.id === edge.to);
  return (
    <div className="flex min-h-0 flex-col">
      <PanelHeader
        leading={<Button size="sm" variant="ghost" icon="arrow-left" onClick={onClearSelection}>All findings</Button>}
        actions={<Badge variant="outline">{edgeKindLabel(edge.kind)}</Badge>}
      />
      <div className="space-y-5 p-4">
        <header className="space-y-1">
          <h3 className="m-0 text-[15px] leading-5 font-semibold tracking-tight text-foreground wrap-anywhere">
            {fromBox?.label ?? edge.from} → {toBox?.label ?? edge.to}
          </h3>
          <p className="m-0 text-xs tabular-nums text-muted-foreground">
            {edge.weight} {edge.weight === 1 ? 'import' : 'imports'}
            {edge.isNew ? ' · Added since previous scan' : ''}
          </p>
        </header>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="primary"
            icon="sparkles"
            disabled={explainDisabled}
            title={explainTitle(explainDisabled)}
            onClick={() => onExplain(`Trace why ${fromBox?.label ?? edge.from} depends on ${toBox?.label ?? edge.to}.`, { kind: 'edge', id: edge.id })}
          >
            Chat About This
          </Button>
          <Button
            size="sm"
            icon="message-square"
            onClick={() => onAskLead(`Inspect and clean up the dependency from ${edge.from} to ${edge.to} (${edge.weight} imports).`)}
          >
            Ask Lead to fix
          </Button>
        </div>

        <PanelSection title="Observed imports" count={edge.evidence.length} variant="inset">
          {edge.evidence.length === 0 ? (
            <p className="m-0 text-xs text-muted-foreground">No direct file evidence recorded for this arrow.</p>
          ) : (
            <div className="space-y-2">
              {edge.evidence.map((ev, i) => (
                <div key={`${ev.file}:${ev.line}:${i}`} className="space-y-0.5 border-b border-edge/60 pb-2 last:border-b-0 last:pb-0">
                  <PathLink path={ev.file} line={ev.line} onOpen={onOpenFile} />
                  <span className="block truncate text-[11px] text-muted-foreground">imports {ev.to}</span>
                </div>
              ))}
            </div>
          )}
        </PanelSection>
      </div>
    </div>
  );
}
