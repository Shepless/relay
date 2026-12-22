import { openSettings } from '../../layouts/nav';
import { shownVersion } from '../../layouts/nav-labels';
import { useLastReady, useTransport, useView } from '../../transport/react';
import { useStore } from '../../transport/store';
import { SettingsDock } from '../SettingsDock';
import { StatusDot } from '../relay/Status';

const HOST_VIEW = { name: 'host' } as const;

/** The phone's way into every host settings area, on the page, with the connection status under it. */
export function MobileHostShortcuts({ className }: { readonly className?: string }) {
  const offline = useStore(useTransport().connection, (status) => status !== 'open');
  const version = useLastReady(useView(HOST_VIEW))?.version ?? null;
  return (
    <section aria-label="Host shortcuts" className={`rounded-lg border border-edge bg-card p-1.5 ${className ?? ''}`}>
      <SettingsDock activeSection={null} touch offline={offline} onPick={(id) => openSettings(id)} />
      <p aria-live="polite" className="m-0 flex min-h-7 items-center justify-center gap-2 text-xs text-muted-foreground tabular-nums">
        <StatusDot tone={offline ? 'planned' : 'completed'} />
        {offline ? 'Offline' : 'Connected'}
        {version !== null && ` · ${shownVersion(version)}`}
      </p>
    </section>
  );
}
