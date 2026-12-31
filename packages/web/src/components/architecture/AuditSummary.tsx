import type { ArchitectureAuditWriteInput, AuditHead } from '@relay-v3/contract';
import { Button } from '../relay/Button';

const metrics = [
  ['issues', 'Issues', 'Design problems to fix'],
  ['boundaryBreaks', 'Boundary breaks', 'Calls that skip a module'],
  ['uncoveredFolders', 'Uncovered folders', 'Active folders without an owner'],
] as const;
type Metric = keyof AuditHead['counts'];

interface Props {
  head: AuditHead;
  selected?: Metric | null;
  onSelect: (metric: Metric) => void;
  onWrite: (action: ArchitectureAuditWriteInput) => void;
  onDismiss: () => void;
  pending?: boolean;
}

const running = (head: AuditHead) => head.progress && ['queued', 'scanning', 'planning', 'reviewing', 'pausing'].includes(head.progress.state);

const states = {
  queued: 'Waiting to start', scanning: 'Mapping files', planning: 'Planning checks', reviewing: 'Checking code',
  pausing: 'Pausing', paused: 'Paused partway', failed: 'Check failed', complete: 'Check complete', superseded: 'Earlier check',
};

function Progress({ head, pending, onWrite }: Props) {
  const p = head.progress;
  if (!p) return null;
  const control = (op: 'pause' | 'resume' | 'cancel') => {
    onWrite({ op, runId: p.runId, expectedRev: p.rev });
  };
  return <div className="flex flex-wrap items-center gap-2 rounded-md bg-card px-3 py-2">
    <div role="status" className="mr-auto">
      {states[p.state]}
      {p.commitSha && ' · ' + p.commitSha.slice(0, 7)} · Checked {p.checkedAreas}{p.totalAreas !== null && ' of ' + p.totalAreas} areas
      {p.message && <p>{p.message}</p>}
      {p.canResume && p.mayHaveSpent && <p>Retrying interrupted work may use more model credits.</p>}
    </div>
    {running(head) && <>
      <Button disabled={pending || p.state === 'pausing'} onClick={() => control('pause')}>Pause</Button>
      <Button disabled={pending} onClick={() => control('cancel')}>Cancel</Button>
    </>}
    {p.canResume && <Button variant="primary" disabled={pending || !head.enabled} onClick={() => control('resume')}>Resume</Button>}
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
    })}>Enable architecture</Button> : !running(head) && !head.progress?.canResume &&
      <Button className="ml-auto" variant="primary" disabled={pending} onClick={() => onWrite({ op: 'run', expectedRev: head.configRev })}>Run check</Button>}
  </div>;
}

export function AuditSummary(props: Props) {
  const { head, selected, onSelect, onDismiss } = props;
  return <section className="space-y-2 px-4 py-3 text-xs wrap-anywhere md:text-sm max-md:[&_button]:min-h-11">
    {head.upgradeNotice && <div className="flex items-center justify-between gap-2 rounded-md bg-secondary p-2">
      {head.upgradeNotice}<Button variant="ghost" onClick={onDismiss}>Dismiss</Button>
    </div>}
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
