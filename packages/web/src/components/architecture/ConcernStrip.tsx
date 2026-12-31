import type { AuditConcern } from '@relay-v3/contract';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';

function status(concern: AuditConcern) {
  if (concern.state === 'split') return [`Split across ${concern.moduleIds.total} modules`, 'text-warning'];
  if (concern.state === 'single') return ['One clear owner', 'text-success'];
  return ['Needs review', 'text-warning'];
}

export function ConcernStrip({ concerns, selectedId, onSelect, onMore }: {
  concerns: readonly AuditConcern[];
  selectedId?: string | null;
  onSelect: (concern: AuditConcern | null) => void;
  onMore?: () => void;
}) {
  const selected = concerns.find(c => c.id === selectedId);
  return <section aria-label="Shared concerns" className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 pb-3">
    <h3 className="text-sm font-semibold">Shared concerns</h3>
    <div className="flex min-w-0 flex-1 basis-64 items-center gap-2 overflow-x-auto">
      {!concerns.length && <span className="text-xs text-muted-foreground">No shared concerns found in checked code</span>}
      {concerns.map(c => {
        const [label, tone] = status(c);
        const breaks = c.overlay.boundaryBreakCount;
        const pressed = c === selected;
        return <button key={c.id} type="button" aria-pressed={pressed} title={c.responsibility + ' — ' + c.explanation}
          className="min-h-11 max-w-64 shrink-0 rounded-md border border-edge bg-card px-3 py-2 text-left text-sm wrap-anywhere hover:bg-secondary focus-visible:-outline-offset-2 aria-pressed:border-primary"
          onClick={() => onSelect(pressed ? null : c)}>
          {c.label} · {c.overlay.issueCount === 1 ? '1 issue' : c.overlay.issueCount + ' issues'}
          <span className={cn('block text-xs', tone)}>{label}</span>
          {!!breaks && <span className="block text-xs text-destructive">Bypassed ({breaks} {breaks === 1 ? 'break' : 'breaks'})</span>}
        </button>;
      })}
      {onMore && <Button className="max-md:min-h-11" onClick={onMore}>More concerns</Button>}
    </div>
    {selected && <p className="basis-full text-xs wrap-anywhere text-muted-foreground">
      {selected.responsibility} · {selected.explanation} Checked {selected.checkedModules} of {selected.totalModules} modules.
    </p>}
  </section>;
}
