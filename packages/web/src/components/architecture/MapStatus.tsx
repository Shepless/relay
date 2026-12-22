// What the Architecture page says about the map itself: mapping progress, a failed AI review and what the map doesn't cover.
import { openSettings } from '../../layouts/nav';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Callout } from '../relay/Extras';
import { Icon, Spinner } from '../relay/Icon';
import type { ArchitectureView } from './tone';

const REVIEW_CAUSES: readonly (readonly [RegExp, string])[] = [
  [/usage limit|rate limit|quota|\b429\b/i, 'The AI model has hit its usage limit.'],
  [/signed-in|sign(ed)?[ -]in|unauthori[sz]ed|authentication|\b40[13]\b/i, 'No signed-in AI account could run the review.'],
  [/timed? ?out/i, 'The AI review took too long.'],
  [/invalid json|incomplete blueprint/i, 'The AI sent back an incomplete answer.'],
];

/** Plain words for a failed AI review; the provider's raw error never reaches the page. */
export const reviewErrorCopy = (raw: string): string =>
  REVIEW_CAUSES.find(([pattern]) => pattern.test(raw))?.[1] ?? 'The AI review stopped before it was done.';

function StepIcon({ status }: { readonly status: 'pending' | 'running' | 'done' | 'failed' | 'checking' }) {
  if (status === 'done') return <Icon name="check" size={14} className="text-success" />;
  if (status === 'running' || status === 'checking') return <Spinner size={14} className="text-primary" />;
  if (status === 'failed') return <Icon name="circle-alert" size={14} className="text-destructive" />;
  return <Icon name="circle-dashed" size={14} className="text-muted-foreground" />;
}

/** Live progress of an AI review; the page header holds its Cancel button. */
export function CheckingCard({ checking }: { readonly checking: ArchitectureView['checking'] }) {
  const steps = checking.steps ?? [];
  const hasSteps = steps.length > 0;
  const pct = checking.progressPct ?? (checking.total > 0 ? Math.min(100, Math.round((checking.done / checking.total) * 100)) : 0);
  const heading = hasSteps ? 'Mapping parts, conventions & trouble spots…' : checking.total === 1 ? 'Checking 1 changed file…' : `Checking ${checking.total} changed files…`;
  return (
    <section aria-label="Mapping progress" aria-live="polite" className="flex flex-col gap-3 rounded-[var(--radius-lg)] border border-edge bg-card p-4 tabular-nums">
      <div className="flex items-center gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-primary/13 text-primary"><Spinner size={16} /></span>
        <h2 className="m-0 min-w-0 flex-1 text-[14px] leading-5 font-semibold text-foreground">{heading}</h2>
        <span className="text-xs text-muted-foreground">{hasSteps ? `${pct}%` : `${checking.done}/${checking.total}`}</span>
      </div>
      <div role="progressbar" aria-label="Mapping progress" aria-valuenow={hasSteps ? pct : checking.done} aria-valuemin={0} aria-valuemax={hasSteps ? 100 : Math.max(1, checking.total)} className="h-1.5 overflow-hidden rounded-full bg-track">
        <i className="block h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${pct}%` }} />
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-xs text-muted-foreground">
        {hasSteps
          ? steps.map((step) => (
            <li key={step.id} className={cn('flex items-center gap-2', step.status === 'running' && 'text-foreground')}>
              <StepIcon status={step.status} />
              <span className="min-w-0 truncate">{step.label}</span>
              {step.detail && <span className="ml-auto shrink-0 text-foreground/42">{step.detail}</span>}
            </li>
          ))
          : checking.files.slice(0, 6).map((file) => (
            <li key={file.path} className="flex items-center gap-2"><StepIcon status={file.status} /><span className="truncate">{file.name}</span></li>
          ))}
      </ul>
    </section>
  );
}

export function ReviewErrorCard({ error, onRetry }: { readonly error: string; readonly onRetry: () => void }) {
  return (
    <div role="alert" aria-label="AI review failed">
      <Callout
        tone="destructive" icon="triangle-alert" title="Couldn't finish the AI review"
        description={`${reviewErrorCopy(error)} What you see below is the last good map.`}
        actions={(
          <>
            <Button variant="primary" size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>
            <Button size="sm" onClick={() => openSettings('general', 'lead')}>Use another model</Button>
          </>
        )}
      />
    </div>
  );
}

/** Says plainly what the map had to leave out, so a clean score is not read as "everything was checked". */
export function CoverageNotice({ view }: { readonly view: ArchitectureView }) {
  const gaps = [
    view.truncated && 'This project is too large to show in full, so some of it is left out.',
    view.historyUnavailable && "Change history couldn't be read, so how often files change is unknown.",
    !view.hasBuildHistory && 'Relay has no build history here yet, so trouble spots are judged from the code alone.',
  ].filter((gap): gap is string => typeof gap === 'string');
  if (gaps.length === 0) return null;
  return (
    <div role="note" aria-label="What this map doesn't cover">
      <Callout tone="neutral" icon="eye-off" title="What this map doesn't cover" description={gaps.join(' ')} />
    </div>
  );
}
