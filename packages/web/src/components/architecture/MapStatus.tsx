// What the Architecture page says about the map itself: mapping progress and a failed update.
import { openSettings } from '../../layouts/nav';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Callout } from '../relay/Extras';
import { Icon, Spinner } from '../relay/Icon';
import { ModelBadge } from '../relay/StepRunner';
import type { ArchitectureView } from './tone';

const REVIEW_CAUSES: readonly (readonly [RegExp, string])[] = [
  [/usage limit|rate limit|quota|\b429\b/i, 'The AI model has hit its usage limit.'],
  [/signed-in|sign(ed)?[ -]in|unauthori[sz]ed|authentication|\b40[13]\b/i, 'No signed-in AI account could run the review.'],
  [/timed? ?out/i, 'The AI review took too long.'],
  [/invalid json|incomplete blueprint/i, 'The AI sent back an incomplete answer.'],
];

/** The engine's words for a Deep audit that saved some of its passes. */
const PARTIAL_AUDIT = /^(\d+) of (\d+) audit passes failed[^:]*: ([\s\S]*)/;

export const isPartialAudit = (raw: string): boolean => PARTIAL_AUDIT.test(raw);

const causeCopy = (raw: string): string =>
  REVIEW_CAUSES.find(([pattern]) => pattern.test(raw))?.[1] ?? 'The AI review stopped before it was done.';

/** Plain words for a failed AI review; the provider's raw error never reaches the page. */
export function reviewErrorCopy(raw: string): string {
  const partial = PARTIAL_AUDIT.exec(raw);
  if (!partial) return causeCopy(raw);
  const [, failed, total, cause = ''] = partial;
  return `${failed} of ${total} audit passes failed. ${causeCopy(cause)} The other passes were saved, and Retry runs only the missing ones unless the code has changed.`;
}

/** The model a running review was routed to; nothing until the engine names one. */
export function CheckingModel({ checking, compact = false }: { readonly checking: ArchitectureView['checking']; readonly compact?: boolean }) {
  if (!checking.model) return null;
  return <ModelBadge model={checking.model} runner={checking.runner} effort={compact ? undefined : checking.effort ?? undefined} size={14} />;
}

/** The model of a saved review, stored as `<runner>/<model>`; the model id may hold slashes of its own. */
export function ReviewedModel({ stored }: { readonly stored: string }) {
  const slash = stored.indexOf('/');
  return <ModelBadge model={stored.slice(slash + 1)} runner={slash < 0 ? undefined : stored.slice(0, slash)} size={14} />;
}

function StepIcon({ status }: { readonly status: 'pending' | 'running' | 'done' | 'failed' | 'checking' }) {
  if (status === 'done') return <Icon name="check" size={14} className="text-success" />;
  if (status === 'running' || status === 'checking') return <Spinner size={14} className="text-primary" />;
  if (status === 'failed') return <Icon name="circle-alert" size={14} className="text-destructive" />;
  return <Icon name="circle-dashed" size={14} className="text-muted-foreground" />;
}

/** A thin bar under the header while the map updates, with a Deep audit's current step in words; the tabs stay usable. */
export function UpdateProgress({ checking }: { readonly checking: ArchitectureView['checking'] }) {
  // The scan reports no progress of its own (what is left over is the last review's), so it shows a short stub.
  const pct = !checking.active ? 10 : Math.min(100, checking.progressPct ?? (checking.total > 0 ? Math.round((checking.done / checking.total) * 100) : 10));
  // A Fast review's percentage is a guess and its step names files, so only its bar shows.
  const step = checking.active && checking.depth === 'deep' ? checking.steps?.find((each) => each.status === 'running')?.label : undefined;
  return (
    <div className="shrink-0">
      {step && <p role="status" className="m-0 truncate px-4 py-1.5 text-xs text-muted-foreground tabular-nums">{`${step} · ${pct}%`}</p>}
      <div role="progressbar" aria-label="Update progress" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} className="h-0.5 bg-track">
        <i className="block h-full bg-primary transition-[width] duration-200" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

/** What is being checked, by which model and how far along; `pct` is null while the review only counts files. */
function CheckingHeader({ checking, pct }: { readonly checking: ArchitectureView['checking']; readonly pct: number | null }) {
  // A Fast review's percentage is a guess, so only its bar shows it.
  const deep = checking.depth === 'deep';
  const heading = pct !== null ? 'Mapping parts, patterns & issues…' : checking.total === 1 ? 'Checking 1 file…' : `Checking ${checking.total} files…`;
  return (
    <div className="flex items-center gap-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-primary/13 text-primary"><Spinner size={16} /></span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h2 className="m-0 text-[14px] leading-5 font-semibold text-foreground">{heading}</h2>
        {checking.model && (
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="shrink-0">{deep ? 'Deep audit' : 'Fast'} ·</span>
            <CheckingModel checking={checking} />
          </div>
        )}
      </div>
      {(deep || pct === null) && <span className="text-xs text-muted-foreground">{pct === null ? `${checking.done}/${checking.total}` : `${pct}%`}</span>}
    </div>
  );
}

/** Live progress of an AI review; the page header holds its Cancel button. */
export function CheckingCard({ checking }: { readonly checking: ArchitectureView['checking'] }) {
  const steps = checking.steps ?? [];
  const hasSteps = steps.length > 0;
  const pct = checking.progressPct ?? (checking.total > 0 ? Math.min(100, Math.round((checking.done / checking.total) * 100)) : 0);
  const deep = checking.depth === 'deep';
  return (
    <section aria-label="Mapping progress" aria-live="polite" className="flex flex-col gap-3 rounded-[var(--radius-lg)] border border-edge bg-card p-4 tabular-nums">
      <CheckingHeader checking={checking} pct={hasSteps ? pct : null} />
      <div role="progressbar" aria-label="Mapping progress" aria-valuenow={hasSteps ? pct : checking.done} aria-valuemin={0} aria-valuemax={hasSteps ? 100 : Math.max(1, checking.total)} className="h-1.5 overflow-hidden rounded-full bg-track">
        <i className="block h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${pct}%` }} />
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-xs text-muted-foreground">
        {hasSteps
          ? steps.map((step) => (
            <li key={step.id} className={cn('flex items-center gap-2', step.status === 'running' && 'text-foreground')}>
              <StepIcon status={step.status} />
              <span className="min-w-0 truncate">{step.label}</span>
              {step.detail && (deep || step.id !== 'read') && <span className="ml-auto shrink-0 text-foreground/42">{step.detail}</span>}
            </li>
          ))
          : checking.files.slice(0, 6).map((file) => (
            <li key={file.path} className="flex items-center gap-2"><StepIcon status={file.status} /><span className="truncate">{file.name}</span></li>
          ))}
      </ul>
    </section>
  );
}

/** A failed or partly finished update over a map that is still good: what stopped it, and the two ways on. */
export function UpdateFailedCard({ cause, partial, onRetry }: { readonly cause: string; readonly partial: boolean; readonly onRetry: () => void }) {
  return (
    <div role="alert" aria-label="Update failed">
      <Callout
        icon="triangle-alert" title={partial ? 'Deep audit partly finished' : "Couldn't finish the update"}
        description={partial ? cause : `${cause} You're seeing the last good map.`}
        actions={(
          <>
            <Button size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>
            <Button variant="ghost" size="sm" onClick={() => openSettings('general', 'lead')}>Use another model</Button>
          </>
        )}
      />
    </div>
  );
}

/** Newer commits may have reached something flagged (every file is listed when the reviewed commit is gone): one click
 *  re-checks just that. */
export function StaleReviewBanner({ onRecheck }: { readonly onRecheck: () => void }) {
  return (
    <div role="status" aria-label="Review out of date">
      <Callout
        icon="refresh-cw" title="Flagged code may have changed" description="Some items may already be fixed."
        actions={<Button size="sm" icon="refresh-cw" onClick={onRecheck}>Re-check changed</Button>}
      />
    </div>
  );
}
