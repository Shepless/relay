import { cn } from '../ui/cn';

/** A thin bar of quota used, in percent (capped at 100): amber past 80 %, red when full. */
export function UsageMeter({ label, percent }: { readonly label: string; readonly percent: number }) {
  const used = Math.min(100, Math.round(percent));
  return (
    <span role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} className="block h-1 overflow-hidden rounded-full bg-muted">
      <span className={cn('block h-full rounded-full', barColour(used))} style={{ width: `${used}%` }} />
    </span>
  );
}

const barColour = (used: number): string => {
  if (used >= 100) return 'bg-destructive';
  return used >= 80 ? 'bg-warning' : 'bg-primary/70';
};
