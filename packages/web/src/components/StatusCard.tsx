import { Activity, Minimize2, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useLastReady, useView } from '../transport/react';
import { Button } from '../ui/button';
import { StatusDot, type StatusTone } from '../ui/status-dot';
import { CardAction } from './BtwCard';
import type { ContextUse } from './ContextMeter';
import { useRailWork } from './LeadRailWork';
import { routeLabels, type LeadRoute, type Provider } from './ModelPicker';
import { ago } from './WorkBoard';

interface StatusCardProps {
  readonly projectId: string;
  /** The open chat's context use; null when none was reported (or no chat is open). */
  readonly context: ContextUse | null;
  /** Lead is replying: Quick Compact waits. */
  readonly running: boolean;
  readonly providers: readonly Provider[];
  /** The chat's own route, as its pill shows it. */
  readonly route: LeadRoute;
  /** Compacts the open chat; null while no chat is open. */
  readonly onCompact: (() => Promise<unknown>) | null;
  readonly onDismiss: () => void;
}

const BASELINE: Readonly<Record<'passing' | 'failing' | 'unknown', { readonly tone: StatusTone; readonly word: string }>> = {
  passing: { tone: 'completed', word: 'Main passing' },
  failing: { tone: 'failed', word: 'Main failing' },
  unknown: { tone: 'planned', word: 'Not checked yet' },
};

/**
 * Above the composer, from `/status`: the chat's context, the project's live work, how main's tests stand and the
 * chat's subscription, read from the views the screen already follows. Nothing is saved: it lives until dismissed.
 */
export function StatusCard({ projectId, context, running, providers, route, onCompact, onDismiss }: StatusCardProps) {
  const work = useRailWork(projectId);
  const baseline = useLastReady(useView({ name: 'baseline', projectId }));
  const provider = providers.find((each) => each.runner === route.runner);
  const labels = routeLabels(providers, route);
  const percent = context === null ? null : Math.min(100, Math.round((context.used / context.size) * 100));
  return (
    <section
      aria-label="Status"
      className="rounded-xl border bg-card/60 text-sm"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onDismiss();
      }}
    >
      <div className="flex items-center gap-2 py-1 pr-1 pl-3">
        <Activity className="size-3.5 shrink-0 text-primary" />
        <span className="font-mono text-xs text-primary">/status</span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">Snapshot · not saved</span>
        <CardAction label="Dismiss (Esc)" onClick={onDismiss}>
          <X />
        </CardAction>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 border-t px-3 py-2 text-xs">
        <Row term="Context">
          <span className="min-w-0 flex-1 truncate">{percent === null ? 'Not reported yet' : `${percent}% used`}</span>
          {onCompact !== null && <QuickCompact running={running} onCompact={onCompact} />}
        </Row>
        <Row term="Work">
          {work === null ? (
            <span className="text-muted-foreground">Loading…</span>
          ) : (
            <span className="min-w-0 truncate">
              {work.running.length} running · {work.owner.length} need you · {work.queued.length} queued
            </span>
          )}
        </Row>
        <Row term="Baseline">
          {baseline === null ? (
            <span className="text-muted-foreground">Loading…</span>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5">
              <StatusDot tone={BASELINE[baseline.standing].tone} size="xs" />
              <span className="truncate">
                {BASELINE[baseline.standing].word}
                {baseline.checkedAt !== null && ` · checked ${ago(baseline.checkedAt)}`}
              </span>
            </span>
          )}
        </Row>
        <Row term="Subscription">
          <span className="min-w-0 truncate">
            {[provider?.label ?? route.runner, labels.model, labels.effort].filter((part) => part !== '').join(' · ')}
            {provider?.usedPercent != null && ` · ${Math.round(provider.usedPercent)}% of quota used`}
          </span>
        </Row>
      </dl>
    </section>
  );
}

function Row({ term, children }: { readonly term: string; readonly children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="flex min-h-8 min-w-0 items-center gap-2">{children}</dd>
    </>
  );
}

/** Compact from the card: waits while Lead replies, and while one is under way. */
function QuickCompact({ running, onCompact }: { readonly running: boolean; readonly onCompact: () => Promise<unknown> }) {
  const [compacting, setCompacting] = useState(false);
  const compact = () => {
    setCompacting(true);
    void onCompact().finally(() => setCompacting(false));
  };
  return (
    <Button size="sm" variant="outline" className="h-11 shrink-0 sm:h-7" disabled={running || compacting} title={running ? 'Lead is replying — compact once it finishes' : undefined} onClick={compact}>
      <Minimize2 /> Quick Compact
    </Button>
  );
}
