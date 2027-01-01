import { OwnerSurface } from '../relay/OwnerSurface';
import { renderSurface, type ArchitectureAuditWriteInput, type AuditHead, type AuditProgress } from '@relay-v3/contract';
import { Button } from '../relay/Button';
import { auditActions, isRunning } from './use-audit';

const metrics = [
  ['issues', 'Issues', 'Design problems to fix'],
  ['boundaryBreaks', 'Boundary breaks', 'Calls that skip a module'],
  ['uncoveredFolders', 'Uncovered folders', 'Active folders without an owner'],
] as const;
type Metric = keyof AuditHead['counts'];

interface Props {
  projectId?: string;
  head: AuditHead;
  selected?: Metric | null;
  onSelect: (metric: Metric) => void;
  onWrite: (action: ArchitectureAuditWriteInput) => void;
  onDismiss: () => void;
  pending?: boolean;
}

const states = {
  queued: 'Waiting to start', scanning: 'Mapping files', planning: 'Planning checks', reviewing: 'Checking code',
  pausing: 'Pausing', complete: 'Check complete', superseded: 'Earlier check',
};

export function recoveryMessage(p: Pick<AuditProgress, 'checkedAreas' | 'totalAreas'> &
  Partial<Pick<AuditProgress, 'reason' | 'model' | 'route' | 'message'>> & { state: string }, branch?: string) {
  const model = p.model ?? p.route?.model;
  const surface = renderSurface({
    code: p.reason ? `audit.${p.reason}` : p.state === 'failed' ? 'audit.failed' : 'audit.paused',
    params: { ...(branch && { branch }), checked: p.checkedAreas, ...(p.totalAreas !== null && { total: p.totalAreas }), ...(model && { model }) },
    ...(p.message && { detail: p.message }),
  });
  const progress = `Checked ${p.checkedAreas}${p.totalAreas !== null ? ' of ' + p.totalAreas : ''} areas`;
  return { surface, progress };
}

export function AuditRecovery({ head, projectId, pending, onWrite }: Pick<Props, 'head' | 'projectId' | 'pending' | 'onWrite'>) {
  const p = head.progress;
  if (!p) return null;
  const { onResume: resume, onRunAgain: rerun } = auditActions(head, pending, onWrite);
  const { surface, progress } = recoveryMessage(p, head.branch);
  return <>
    {surface.title !== progress && <p>{progress}</p>}
    <OwnerSurface variant="banner" {...(projectId && { projectId })} surface={surface}
      onResume={resume} onRetry={p.canResume ? resume : rerun} onRunAgain={rerun}
    />
    {p.canResume && p.mayHaveSpent && <p>Retrying interrupted work may use more model credits.</p>}
  </>;
}

function Progress(props: Props) {
  const { head, pending, onWrite } = props;
  const p = head.progress;
  if (!p) return null;
  if (p.state === 'paused' || p.state === 'failed') return <AuditRecovery {...props} />;
  const control = (op: 'pause' | 'cancel') => {
    onWrite({ op, runId: p.runId, expectedRev: p.rev });
  };
  return <div className="flex flex-wrap items-center gap-2 rounded-md bg-card px-3 py-2">
    <div role="status" className="mr-auto">
      {states[p.state]}
      {p.commitSha && ' · ' + p.commitSha.slice(0, 7)} · Checked {p.checkedAreas}{p.totalAreas !== null && ' of ' + p.totalAreas} areas
      {p.message && <p>{p.message}</p>}
    </div>
    {isRunning(head) && <>
      <Button disabled={pending || p.state === 'pausing'} onClick={() => control('pause')}>Pause</Button>
      <Button disabled={pending} onClick={() => control('cancel')}>Cancel</Button>
    </>}
  </div>;
}

function Heading({ head, pending, onWrite }: Props) {
  return <div className="flex flex-wrap items-center gap-2">
    <h2 className="text-lg font-semibold">{head.mapRunId ? 'System architecture' : 'Build the map and check the code'}</h2>
    <span className="text-xs text-muted-foreground" title={head.commitSha ?? undefined}>{head.branch}
      {head.commitSha && ' · ' + head.commitSha.slice(0, 7)}
      {head.scannedAt !== null && ' · ' + new Date(head.scannedAt).toLocaleDateString()}
      {head.stale && ' · Map is out of date'}
    </span>
    {!head.enabled ? <Button className="ml-auto" disabled={pending} onClick={() => onWrite({
      op: 'configure', enabled: true, afterMilestone: false, expectedRev: head.configRev,
    })}>Enable architecture</Button> : !isRunning(head) && !head.progress?.canResume &&
      <Button className="ml-auto" variant="primary" disabled={pending} onClick={() => onWrite({ op: 'run', expectedRev: head.configRev })}>Run check</Button>}
  </div>;
}

export function AuditSummary(props: Props) {
  const { head, selected, onSelect, onDismiss } = props;
  return <section className="min-h-0 overflow-y-auto space-y-2 px-4 py-3 text-xs wrap-anywhere md:text-sm">
    {head.upgradeNotice && <OwnerSurface variant="inline" surface={{ code: 'audit.schedule_retired' }} onDismiss={onDismiss} />}
    <Heading {...props} />
    {!head.mapRunId && <p>See which modules depend on each other. Opening this screen and enabling it cost nothing. Running a check uses your model allowance.</p>}
    <div className="grid grid-cols-3 divide-x divide-hairline">
      {metrics.map(([key, title, subtitle]) => <button key={key} type="button" aria-pressed={selected === key}
        className="min-h-11 px-1 text-xs hover:bg-secondary aria-pressed:bg-secondary md:px-4 md:text-left md:text-sm"
        onClick={() => onSelect(key)}>
        <strong className="block text-base tabular-nums md:mr-2 md:inline md:text-lg">{head.counts[key] ?? 'Unknown'}</strong>
        {title}<span className="hidden text-xs text-muted-foreground md:block">{subtitle}</span>
      </button>)}
    </div>
    {head.mapRunId && Object.values(head.coverage).some(c => c.state !== 'complete') && <p>Counts cover checked areas only.</p>}
    {head.needsRecheck > 0 && <p>Issues to recheck · {head.needsRecheck}</p>}
    <Progress {...props} />
  </section>;
}
