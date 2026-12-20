import type { WorkflowStep } from '@relay-v3/contract';
import { cn } from '../../ui/cn';
import { floatingSurface } from '../../ui/popover';
import { Button } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { StatusIcon } from '../relay/Status';
import type { formatWorkflowProblems } from './workflow-model';

/**
 * Calm hairline notice strips between the canvas strip and the canvas, plus the floating corner toast for call errors.
 */

type Notice = ReturnType<typeof formatWorkflowProblems>[number];
export type Fix = Notice['fixes'][number];
/** A step's title as the canvas draws it. */
export type Label = (step: string) => string;
export type Origin = 'global' | 'inherited' | 'override' | 'project';

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Phone-only hairline origin notice (desktop carries this inline inside the 40px canvas strip). */
export function ScopeBanner({ origin, busy, onReset }: { readonly origin: Origin; readonly busy: boolean; readonly onReset: () => void }) {
  if (origin === 'inherited') {
    return (
      <section role="status" className="flex min-h-9 shrink-0 items-center gap-2 border-b border-hairline py-1 pr-3 pl-4 text-[13px] leading-[18px] text-muted-foreground">
        <Icon name="globe" size={14} className="shrink-0" />
        <span className="min-w-0 truncate">Inherited from global. Saving creates a project override.</span>
      </section>
    );
  }
  if (origin !== 'override') return null;
  return (
    <section aria-label="Project override" className="flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-b border-hairline py-1 pr-3 pl-4 text-[13px] leading-[18px]">
      <Icon name="workflow" size={14} className="shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 text-muted-foreground"><span className="font-medium text-foreground">Project override</span> · This project runs its own copy.</span>
      <Button size="sm" variant="toolbar" className="h-6 px-2 text-xs" disabled={busy} onClick={onReset}>Reset to global</Button>
    </section>
  );
}

/** What stops a save, rendered as compact hairline rows with 14px status icons and quick-fix pills. */
export function ProblemBanner({ notices, onFix }: { readonly notices: readonly Notice[]; readonly onFix: (fix: Fix) => void }) {
  if (notices.length === 0) return null;
  return (
    <section role="alert" className="flex shrink-0 flex-col divide-y divide-edge border-b border-hairline text-[13px] leading-[18px]">
      {notices.map((notice) => (
        <div key={notice.text} className="flex min-h-9 flex-wrap items-center gap-2 py-1 pr-3 pl-4">
          <StatusIcon tone="failed" size={14} />
          <span className="min-w-0">{notice.text}</span>
          {notice.fixes.map((each) => (
            <Button key={each.label} size="sm" variant="toolbar" className="h-6 px-2 text-xs" onClick={() => onFix(each)}>{each.label}</Button>
          ))}
        </div>
      ))}
    </section>
  );
}

interface ModelBannerProps {
  readonly steps: readonly WorkflowStep[];
  readonly label: Label;
  readonly onPick: (step: string) => void;
}

/** Steps with no model yet: one compact hairline row with quick-fix pills that open each step. Never a save error. */
export function ModelBanner({ steps, label, onPick }: ModelBannerProps) {
  if (steps.length === 0) return null;
  return (
    <section role="status" className="flex min-h-9 shrink-0 flex-wrap items-center gap-2 border-b border-hairline py-1 pr-3 pl-4 text-[13px] leading-[18px]">
      <StatusIcon tone="needs_user" size={14} />
      <span className="tabular-nums">{plural(steps.length, 'step needs a model', 'steps need a model')}</span>
      {steps.map((step) => (
        <Button key={step.step_name} size="sm" variant="toolbar" className="h-6 px-2 text-xs" onClick={() => onPick(step.step_name)}>{label(step.step_name)}</Button>
      ))}
      <span className="text-xs text-muted-foreground">Pauses for the owner before running · saving is still allowed</span>
    </section>
  );
}

/** Floating corner toast for the last failed call or non-blocking view error. */
export function CallError({ message, onRetry, className }: { readonly message: string | null; readonly onRetry?: (() => void) | undefined; readonly className?: string | undefined }) {
  if (message === null) return null;
  return (
    <div
      role="alert"
      className={cn(
        floatingSurface,
        'pointer-events-auto flex max-w-[calc(100%-1.5rem)] items-center gap-2 rounded-full border border-destructive/40 py-1 pr-1.5 pl-3 text-[13px] leading-[18px]',
        className,
      )}
    >
      <StatusIcon tone="failed" size={14} />
      <span className="min-w-0 truncate">{message}</span>
      {onRetry !== undefined && (
        <Button size="sm" variant="ghost" className="h-6 rounded-full px-2 text-xs text-primary" onClick={onRetry}>Retry</Button>
      )}
    </div>
  );
}
