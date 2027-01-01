import type { RenderedSurface } from '@relay-v3/contract';
import { OwnerSurface } from '../relay/OwnerSurface';
import { followLink } from '../../layouts/nav';
import { Button } from '../relay/Button';
import { FlatListRow } from '../relay/Panel';
import { Icon } from '../relay/Icon';
import { StatusIcon } from '../relay/Status';
import { canOwn, pullOwnState, pullSignals, type PullNames, type PullOwnState, type PullRow as Row } from './pull-row-model';

interface RowProps {
  readonly pointer: { href: string; label: string } | undefined;
  readonly row: Row;
  readonly alertsOn: boolean;
  readonly names: PullNames;
  readonly owning: boolean;
  /** Set when the last Own on this row failed. */
  readonly error: RenderedSurface | null;
  readonly onOwn: (prNumber: number) => void;
}

function OwnColumn({ state, row, alertsOn, owning, error, onOwn }: { readonly state: PullOwnState; readonly row: Row; readonly alertsOn: boolean; readonly owning: boolean; readonly error: RenderedSurface | null; readonly onOwn: (prNumber: number) => void }) {
  if (state.kind === 'own') {
    return (
      <Button
        size="sm"
        loading={owning}
        disabled={!canOwn(state, alertsOn)}
        aria-label={owning ? `Owning #${row.number}` : `Own #${row.number}`}
        aria-describedby={error ? `pull-error-${row.number}` : undefined}
        onClick={() => onOwn(row.number)}
      >
        {owning ? 'Owning…' : 'Own'}
      </Button>
    );
  }
  if (state.kind === 'held') return <span><span className="font-medium text-foreground">{state.who}</span>{state.watching ? ' · Watching' : null}</span>;
  if (state.kind === 'elsewhere') return <span>Watched in {state.project}</span>;
  return <span>{state.text}</span>;
}

/** One open pull request: what it is and how it stands on the left, who holds it (or the one Own button) on the right. */
export function PullRow({ pointer, row, alertsOn, names, owning, error, onOwn }: RowProps) {
  const state = pullOwnState(row, alertsOn, names);
  const ownership = <OwnColumn state={state} row={row} alertsOn={alertsOn} owning={owning} error={error} onOwn={onOwn} />;
  const failure = error && <div id={`pull-error-${row.number}`} className="col-start-2 mt-1.5 min-w-0 md:col-span-2"><OwnerSurface variant="inline" prefix={`Couldn't own #${row.number}`} surface={error} /></div>;
  if (pointer) return (
    <FlatListRow className="flex min-w-0 flex-wrap items-center gap-2 px-4 text-sm tabular-nums">
      <a className="touch-target flex min-w-0 flex-1 items-center hover:underline" href={pointer.href} onClick={followLink}>
        <span className="truncate">#{row.number} · {pointer.label}</span>
      </a>
      <a className="touch-target inline-flex items-center text-primary hover:underline" href={row.url} target="_blank" rel="noreferrer">GitHub</a>
      {ownership}
      {failure}
    </FlatListRow>
  );
  return (
    <FlatListRow className="grid grid-cols-[20px_minmax(0,1fr)] items-center gap-x-2.5 px-4 py-2.5 md:px-3 md:grid-cols-[20px_minmax(0,1fr)_auto]">
      <Icon name="git-pull-request" size={16} className="mt-0.5 self-start justify-self-center text-muted-foreground" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <a href={row.url} target="_blank" rel="noreferrer" className="w-fit max-w-full rounded-xs text-sm leading-5 font-medium break-words text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring">
          <span className="mr-1.5 font-normal text-muted-foreground">#{row.number}</span>{row.title}
        </a>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span>{row.author.login}</span>
          <span className="font-mono break-all">{row.branch} → {row.baseBranch}</span>
          {row.draft ? <span className="inline-flex h-5 items-center rounded-sm border border-raised-edge px-1.5 font-medium">Draft</span> : null}
          {pullSignals(row).map((signal) => (
            <span key={signal.word} className="inline-flex items-center gap-1 whitespace-nowrap"><StatusIcon tone={signal.tone} size={14} />{signal.word}</span>
          ))}
        </div>
      </div>
      <div className="col-start-2 flex min-w-0 flex-col items-start gap-0.5 pt-1.5 text-sm text-muted-foreground md:col-start-3 md:max-w-60 md:items-end md:pt-0 md:pl-3 md:text-right">
        {ownership}
      </div>
      {failure}
    </FlatListRow>
  );
}
