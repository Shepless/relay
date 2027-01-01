import type { RpcOutput } from '@relay-v3/contract';
import { useState, type ReactNode } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { CardAction } from './BtwCard';
import { BlockFrame } from './CodeBlock';
import type { ContextUse } from './ContextMeter';
import { useRailWork } from './LeadRailWork';
import { routeLabels, type LeadRoute, type Provider } from './ModelPicker';
import { OwnerSurface } from './relay/OwnerSurface';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { StatusIcon, type StatusTone } from './relay/Status';
import { ago } from './work-index';

type MainChecks = RpcOutput<'pipeline.baseline'>;

export function mainCheckAge(baseline: MainChecks | null) {
  return baseline?.checkedAt == null ? null : ago(baseline.checkedAt);
}

/** Keep a run in progress when the checks popover closes and reopens. */
export function useMainCheckFailure(projectId: string, baseline: MainChecks | null) {
  const socket = useTransport();
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  if (baseline?.standing !== 'failing') return null;
  const run = async () => {
    setRunning(true);
    setFailure(null);
    try {
      await socket.call('pipeline.tests', { op: 'run' }, projectId);
    } catch (error) {
      setFailure(error);
    } finally {
      setRunning(false);
    }
  };
  return <>
    <OwnerSurface variant="inline" className="w-full" projectId={projectId}
      surface={{
        code: 'baseline.failed',
        highlights: [...(baseline.checkLabel ? [baseline.checkLabel] : []), ...(baseline.highlights ?? [])],
        detail: baseline.detail ?? '',
      }}
      actionsDisabled={running} onRunAgain={run} />
    {failure != null && <OwnerSurface variant="inline" failure={failure} projectId={projectId} onRetry={run} />}
  </>;
}

interface StatusCardProps {
  readonly projectId: string;
  /** The open chat's context use; null when none was reported (or no chat is open). */
  readonly context: ContextUse | null;
  /** Lead is replying: Quick Compact waits. */
  readonly running: boolean;
  /** A compaction is under way: Quick Compact waits. */
  readonly compacting: boolean;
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

function MainCheckStatus({ baseline }: { baseline: MainChecks | null }) {
  if (baseline === null) return <span className="text-muted-foreground">Loading…</span>;
  const { tone, word } = BASELINE[baseline.standing];
  const checked = mainCheckAge(baseline);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <StatusIcon tone={tone} size={14} />
      <span className="truncate">{word}{checked !== null && ` · checked ${checked}`}</span>
    </span>
  );
}

/**
 * Above the composer, from `/status`: the chat's context, the project's live work, how main's tests stand and the
 * chat's subscription, read from the views the screen already follows. Nothing is saved: it lives until dismissed.
 */
export function StatusCard({ projectId, context, running, compacting, providers, route, onCompact, onDismiss }: StatusCardProps) {
  const work = useRailWork(projectId);
  const baseline = useLastReady(useView({ name: 'baseline', projectId }));
  const failure = useMainCheckFailure(projectId, baseline);
  const provider = providers.find((each) => each.runner === route.runner);
  const labels = routeLabels(providers, route);
  const percent = context === null ? null : Math.min(100, Math.round((context.used / context.size) * 100));
  return (
    <section
      aria-label="Status"
      className="text-sm"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onDismiss();
      }}
    >
      <BlockFrame
        title={
          <span className="flex min-w-0 items-center gap-2">
            <Icon name="gauge" className="text-primary" />
            <span className="code text-primary">/status</span>
            <span className="caption min-w-0 truncate font-normal text-muted-foreground">Snapshot · not saved</span>
          </span>
        }
        actions={<CardAction icon="x" label="Dismiss (Esc)" onClick={onDismiss} />}
      >
        <div className="flex min-w-0 items-start gap-3 px-4 py-3">
          <dl className="small grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5">
        <Row term="Context">
          <span className="min-w-0 flex-1 truncate">{percent === null ? 'Not reported yet' : `${percent}% used`}</span>
          {onCompact !== null && (
            <QuickCompact
              disabled={running || compacting}
              running={running}
              onCompact={() => {
                // closed so the feed, where the compaction shows, is in view
                onDismiss();
                void onCompact();
              }}
            />
          )}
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
        <Row term="Main branch checks">
          <MainCheckStatus baseline={baseline} />
        </Row>
        <Row term="Subscription">
          <span className="min-w-0 truncate">
            {[provider?.label ?? route.runner, labels.model, labels.effort].filter((part) => part !== '').join(' · ')}
            {provider?.usedPercent != null && ` · ${Math.round(provider.usedPercent)}% of quota used`}
          </span>
        </Row>
          </dl>
        </div>
        {failure && <div className="flex min-w-0 flex-col gap-2 px-4 pb-3">{failure}</div>}
      </BlockFrame>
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
function QuickCompact({ disabled, running, onCompact }: { readonly disabled: boolean; readonly running: boolean; readonly onCompact: () => void }) {
  return (
    <Button size="sm" icon="chevrons-up-down" className="shrink-0" disabled={disabled} title={running ? 'Lead is replying — compact once it finishes' : undefined} onClick={onCompact}>
      Quick Compact
    </Button>
  );
}
