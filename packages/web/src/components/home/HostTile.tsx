import type { RpcOutput } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { openSettings } from '../../layouts/nav';
import { shownVersion } from '../../layouts/nav-labels';
import { useLastReady, useRetryView, useView } from '../../transport/react';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Icon } from '../relay/Icon';
import { EmptyState } from '../relay/Panel';
import { StatusDot, type StatusTone } from '../relay/Status';
import { HomeTile, meterTone, TileLink, TileMeter } from './HomeTile';

type Host = RpcOutput<'global.server.status'>;
type Governor = NonNullable<Host['governor']>;

const SERVER_VIEW = { name: 'server' } as const;

const LOAD: Readonly<Record<Governor['pressure'], { readonly label: string; readonly tone: StatusTone }>> = {
  normal: { label: 'Normal load', tone: 'completed' },
  elevated: { label: 'Busy', tone: 'building' },
  saturated: { label: 'Saturated', tone: 'needs_user' },
  critical: { label: 'Saturated', tone: 'failed' },
};
const LEASE_KINDS = ['agent', 'chat', 'test'] as const;

const gb = (bytes: number): number => Math.round(bytes / 1e9);
const share = (part: number, whole: number): number => (whole > 0 ? Math.max(0, Math.min(100, Math.round((part / whole) * 100))) : 0);

function slotsLine({ leases }: Governor): string {
  const slots = LEASE_KINDS.flatMap((kind) => leases.filter((lease) => lease.kind === kind)).map((lease) => `${lease.active}/${lease.cap} ${lease.kind}`);
  const waiting = leases.reduce((sum, lease) => sum + lease.waiting, 0);
  return [...slots, ...(waiting > 0 ? [`${waiting} waiting`] : [])].join(' · ');
}

function Row({ label, meter, children }: { readonly label: string; readonly meter?: number | undefined; readonly children: ReactNode }) {
  return (
    <div className="grid min-h-9 flex-1 grid-cols-[4rem_minmax(0,1fr)_auto] items-center gap-3 md:min-h-7.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      {meter !== undefined && <dd className="m-0"><TileMeter label={label} value={meter} tone={meterTone(meter, 'neutral')} /></dd>}
      <dd className={`m-0 text-right font-medium ${meter === undefined ? 'col-span-2' : 'col-start-3'}`}>{children}</dd>
    </div>
  );
}

function Readings({ host }: { readonly host: Host }) {
  const { cpu, memory, disk, diskFreeBytes, engines, governor, updateAvailable } = host;
  return (
    <>
      <dl className="m-0 flex flex-1 flex-col text-[13px] tabular-nums">
        {cpu && <Row label="CPU" meter={share(cpu.percent, 100)}>{Math.round(cpu.percent)}%</Row>}
        {memory && <Row label="Memory" meter={share(memory.usedBytes, memory.totalBytes)}>{gb(memory.usedBytes)} of {gb(memory.totalBytes)} GB</Row>}
        <Row label="Disk" meter={disk && share(disk.usedBytes, disk.totalBytes)}>{gb(disk?.freeBytes ?? diskFreeBytes)} GB free</Row>
        {engines && <Row label="Engines">{engines.active}/{engines.total} awake</Row>}
        {governor && <Row label="Slots">{slotsLine(governor)}</Row>}
      </dl>
      {updateAvailable !== null && (
        <div className="-mx-2 mt-2 -mb-1 flex items-center gap-2 rounded-md bg-primary/12 py-1.5 pr-1.5 pl-3 text-[13px] font-medium">
          <span className="min-w-0 flex-1 wrap-anywhere tabular-nums">{shownVersion(updateAvailable)} is available</span>
          <Button size="sm" onClick={() => openSettings('server', 'updates')}>
            Update
            <Icon name="arrow-right" size={14} />
          </Button>
        </div>
      )}
    </>
  );
}

/** The host's live load from its `server` view, and the update when there is one. */
export function HostTile({ className }: { readonly className?: string }) {
  const entry = useView(SERVER_VIEW);
  const retry = useRetryView(SERVER_VIEW);
  const host = useLastReady(entry);
  const load = host?.governor && LOAD[host.governor.pressure];
  return (
    <HomeTile
      title="Host"
      className={className ?? ''}
      note={load && (
        <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot tone={load.tone} />
          <span className="truncate">{load.label}</span>
        </span>
      )}
      actions={<TileLink onClick={() => openSettings('server')}>Server</TileLink>}
    >
      {host !== null ? <Readings host={host} /> : entry.status === 'error' ? (
        <EmptyState tone="error" icon="circle-alert" title="Host status unavailable" description={entry.message} action={<Button icon="refresh-cw" onClick={retry}>Retry</Button>} />
      ) : (
        <div role="status" aria-busy="true" aria-label="Loading host status" className="flex flex-col gap-4 py-2">
          {[0, 1, 2, 3].map((index) => <Skeleton key={index} className="h-2.5 w-full rounded-full" />)}
        </div>
      )}
    </HomeTile>
  );
}
