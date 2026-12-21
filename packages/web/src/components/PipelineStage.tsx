import type { ReactNode } from 'react';
import { cn } from '../ui/cn';

interface PipelineStageProps {
  readonly step: number;
  readonly title: string;
  readonly sub: string;
  readonly actions?: ReactNode;
  /** Omit row dividers when the body renders its own `FlatList` hairlines. */
  readonly flush?: boolean;
  readonly children: ReactNode;
}

/** One frameless numbered stage of a project's pipeline: shared header and hairline body on `--background`. */
export function PipelineStage({ step, title, sub, actions, flush = false, children }: PipelineStageProps) {
  return (
    <section aria-label={title} className="flex min-w-0 shrink-0 flex-col pt-3 first:pt-1">
      <header className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-0.5 pb-1.5">
        <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-full bg-primary/15 text-[11px] font-semibold tabular-nums text-primary">{step}</span>
        <span className="min-w-0 relay-overline text-muted-foreground">{title}</span>
        <span className="small order-3 basis-full font-normal text-muted-foreground">{sub}</span>
        {actions != null ? <span className="order-2 ml-auto flex shrink-0 flex-wrap items-center gap-2 md:gap-3">{actions}</span> : null}
      </header>
      <div className={cn('flex min-w-0 flex-col', !flush && 'divide-y divide-hairline')}>
        {children}
      </div>
    </section>
  );
}

/** One hairline row inside a frameless `PipelineStage`, aligned to the page keyline. */
export function StageRow({ top, className, children }: { readonly top?: boolean; readonly className?: string; readonly children: ReactNode }) {
  return (
    <div className={cn('flex min-w-0 gap-3', top ? 'items-start py-3' : 'min-h-12 items-center py-2', className)}>
      {children}
    </div>
  );
}

/** One label + description + control row inside a frameless `PipelineStage`. */
export function StageSettingRow({ label, description, control }: { readonly label: string; readonly description?: ReactNode; readonly control: ReactNode }) {
  return (
    <div className="flex min-h-12 min-w-0 flex-col gap-2 py-3 md:flex-row md:items-center md:gap-3 md:py-2">
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="label">{label}</span>
        {description != null ? <span className="small text-muted-foreground">{description}</span> : null}
      </div>
      {control != null ? <div className="flex items-center gap-2 md:shrink-0">{control}</div> : null}
    </div>
  );
}
