import type { RpcOutput } from '@relay-v3/contract';
import { CLEANUP_BUCKETS } from '@relay-v3/contract';
import { useState } from 'react';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { formatBytes } from './files-grouping';
import { Button } from './relay/Button';
import { Skeleton } from './relay/Extras';
import { Checkbox, Select } from './relay/Form';
import { Icon } from './relay/Icon';
import { EmptyState } from './relay/Panel';
import { Sheet } from './relay/Templates';
import { useRemote } from './SettingsPanel';

type Cleanup = RpcOutput<'files.cleanup'>;
type Bucket = (typeof CLEANUP_BUCKETS)[number];

const BUCKET_LABELS: Readonly<Record<Bucket, string>> = {
  unlinkedScreenshots: 'Unlinked QA screenshots',
  unlinkedUploads14d: 'Unlinked uploads older than 14 days',
  unlinkedReportsDesigns: 'Unlinked reports & designs',
  archivedMilestoneFiles: 'Files from archived milestones',
};

/** The buckets a clean-up starts with chosen: the throwaway ones, when they hold anything. */
const DEFAULT_BUCKETS: readonly Bucket[] = ['unlinkedScreenshots', 'unlinkedUploads14d'];

const NEVER = 'never';
const WINDOWS = [14, 30, 90] as const;

const filesOf = (count: number): string => `${count} ${count === 1 ? 'file' : 'files'}`;

/**
 * The auto-clean window as a Select (Never / 14 / 30 / 90 days) that saves each choice at once through
 * `files.settings`; a window set another way (the Lead's) is listed too, so the Select never shows a blank. A refusal
 * says why under the Select and leaves the saved window as it was.
 */
export function RetentionSelect({ projectId, days, onSaved, offLabel = 'Never' }: {
  readonly projectId: string;
  /** The saved window in days; null: off. */
  readonly days: number | null;
  readonly onSaved: (days: number | null) => void;
  readonly size?: 'sm' | 'md';
  /** What the window being off is called. */
  readonly offLabel?: string;
}) {
  const socket = useTransport();
  const [saving, setSaving] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const windows: readonly number[] = days === null || WINDOWS.some((each) => each === days) ? WINDOWS : [...WINDOWS, days].sort((a, b) => a - b);
  const options = [{ value: NEVER, label: offLabel }, ...windows.map((each) => ({ value: String(each), label: `${each} days` }))];
  const choose = (next: string) => {
    const retentionDays = next === NEVER ? null : Number(next);
    setSaving({ busy: true, error: null });
    socket.call('files.settings', { op: 'set', retentionDays }, projectId).then(
      (saved) => { setSaving({ busy: false, error: null }); onSaved(saved.retentionDays); },
      (error: unknown) => setSaving({ busy: false, error: `Not saved: ${messageOf(error)}` }),
    );
  };
  return (
    <div className="flex w-full min-w-0 flex-col items-stretch gap-1 md:w-auto md:items-end">
      <Select aria-label="Auto-clean after" size="md" className="w-full md:w-36" disabled={saving.busy} value={days === null ? NEVER : String(days)} options={options} onValueChange={choose} />
      {saving.error !== null && <p role="alert" className="small m-0 break-words text-destructive">{saving.error}</p>}
    </div>
  );
}

interface CleanupSheetProps {
  readonly projectId: string;
  readonly onClose: () => void;
  /** Files were deleted: the file list reads again. */
  readonly onCleaned: () => void;
}

/** What a clean-up would delete now (read afresh each time it opens): a skeleton while it reads, and why not (with Retry) when it cannot. */
export function CleanupSheet({ projectId, onClose, onCleaned }: CleanupSheetProps) {
  const socket = useTransport();
  const read = () => socket.call('files.cleanup', { op: 'preview' }, projectId);
  const preview = useRemote(read);
  const close = (open: boolean) => !open && onClose();
  if (preview.value !== null) return <CleanupForm projectId={projectId} preview={preview.value} onClose={onClose} onCleaned={onCleaned} />;
  return (
    <Sheet open onOpenChange={close} kind="form" title="Clean up files" footer={<Button size="md" onClick={onClose}>Cancel</Button>}>
      <div className="flex flex-col gap-3 p-4">
        {preview.error === null
          ? <div role="status" aria-label="Counting files" className="flex flex-col gap-2"><Skeleton className="h-10" /><Skeleton className="h-10" /><Skeleton className="h-10" /></div>
          : (
            <EmptyState
              size="panel"
              tone="error"
              icon="circle-alert"
              title="Couldn't preview cleanup"
              description={preview.error}
              action={<Button size="sm" icon="rotate-cw" onClick={() => void preview.run(read, 'Could not read')}>Retry</Button>}
            />
          )}
      </div>
    </Sheet>
  );
}

function CleanupForm({ projectId, preview, onClose, onCleaned }: CleanupSheetProps & { readonly preview: Cleanup }) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const [picked, setPicked] = useState<ReadonlySet<Bucket>>(() => new Set(DEFAULT_BUCKETS.filter((bucket) => preview.buckets[bucket].count > 0)));
  const [retention, setRetention] = useState(preview.retentionDays);
  const [running, setRunning] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const chosen = CLEANUP_BUCKETS.filter((bucket) => picked.has(bucket));
  const files = chosen.reduce((sum, bucket) => sum + preview.buckets[bucket].count, 0);
  const bytes = chosen.reduce((sum, bucket) => sum + preview.buckets[bucket].bytes, 0);
  const toggle = (bucket: Bucket, on: boolean) => setPicked((now) => { const next = new Set(now); if (on) next.add(bucket); else next.delete(bucket); return next; });

  const run = () => {
    setRunning({ busy: true, error: null });
    socket.call('files.cleanup', { op: 'run', buckets: chosen }, projectId).then(
      () => { onCleaned(); onClose(); },
      (error: unknown) => setRunning({ busy: false, error: `Not deleted: ${messageOf(error)}` }),
    );
  };

  const footer = (
    <>
      <Button size="md" disabled={running.busy} onClick={onClose}>Cancel</Button>
      {!phone && <span className="flex-1" />}
      {/* a phone's footer is too narrow for the full label: the button takes the rest of the row and its label truncates */}
      <Button size="md" variant="danger" icon="trash-2" className={cn('min-w-0 shrink', phone && 'flex-1')} disabled={chosen.length === 0} loading={running.busy} onClick={run}>
        <span className="truncate">{running.busy ? 'Deleting…' : `Delete selected · ${filesOf(files)} · ${formatBytes(bytes)}`}</span>
      </Button>
    </>
  );
  return (
    <Sheet open onOpenChange={(open) => !open && !running.busy && onClose()} kind="form" title="Clean up files" footer={footer}>
      <div className="flex flex-col gap-4 p-4 md:px-6">
        <span className="small text-muted-foreground">Choose what to delete. Counts and sizes update as files change.</span>
        <div className="flex flex-col divide-y divide-hairline">
          {CLEANUP_BUCKETS.map((bucket) => {
            const { count, bytes: bucketBytes } = preview.buckets[bucket];
            const empty = count === 0;
            return (
              <div
                key={bucket}
                aria-disabled={empty || undefined}
                className="flex min-h-11 min-w-0 items-center justify-between gap-3 py-2 pointer-coarse:min-h-13"
              >
                <div className="min-w-0 flex-1">
                  <Checkbox checked={picked.has(bucket)} disabled={running.busy || empty} onCheckedChange={(on) => toggle(bucket, on)}>
                    <span className="label truncate">{BUCKET_LABELS[bucket]}</span>
                  </Checkbox>
                </div>
                <span className={cn('caption shrink-0 whitespace-nowrap tabular-nums text-muted-foreground', (empty || running.busy) && 'opacity-50')}>
                  {filesOf(count)} · {formatBytes(bucketBytes)}
                </span>
              </div>
            );
          })}
        </div>
        <div className="flex items-start gap-2.5 rounded-md bg-secondary px-3 py-2.5 text-xs leading-[18px] text-muted-foreground">
          <Icon name="shield" size={14} className="mt-0.5 shrink-0" />
          <p className="m-0 min-w-0">
            <strong className="font-semibold text-foreground">Protected.</strong>{' '}
            Living Docs and files attached to active milestones or slices are never included.
          </p>
        </div>
        <div className="flex min-w-0 flex-col gap-2 border-t border-hairline pt-3 md:flex-row md:items-center md:gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="label">Auto-clean after</span>
            <span className="small text-muted-foreground">Unlinked screenshots &amp; uploads, nightly.</span>
          </div>
          <RetentionSelect projectId={projectId} days={retention} onSaved={setRetention} />
        </div>
        {running.error !== null && <p role="alert" className="small m-0 break-words text-destructive">{running.error}</p>}
      </div>
    </Sheet>
  );
}
