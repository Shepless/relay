import { cn } from '../ui/cn';

/** A bar of quota used, in percent (capped at 100), in the kit's meter look (`Progress variant="meter"`): blue, amber from 80 %, red when full. */
export function UsageMeter({ label, percent }: { readonly label: string; readonly percent: number }) {
  const used = Math.min(100, Math.round(percent));
  return (
    <span role="meter" aria-label={label} aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} className="block h-1.5 overflow-hidden rounded-full bg-secondary">
      <span className={cn('block h-full rounded-full', barColour(used))} style={{ width: `${used}%` }} />
    </span>
  );
}

const barColour = (used: number): string => {
  if (used >= 100) return 'bg-destructive';
  return used >= 80 ? 'bg-warning' : 'bg-info';
};
