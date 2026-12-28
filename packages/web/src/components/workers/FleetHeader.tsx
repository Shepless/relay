import { cn } from '../../ui/cn';
import { Icon } from '../relay/Icon';
import { StatusIcon } from '../relay/Status';
import { jobsOf, type Attention, type Fleet, type Machine } from './model';

const MAX_PIPS = 16;

/** One machine's job slots as pips: blue for a running job, grey for a free slot, an outline for a slot held back by throttling. */
function SlotPips({ machine, className }: { readonly machine: Pick<Machine, 'running' | 'slots' | 'baseSlots' | 'name'>; readonly className?: string }) {
  const total = Math.min(MAX_PIPS, machine.baseSlots);
  const pips = Array.from({ length: total }, (_, index) => (index < machine.running ? 'used' : index < machine.slots ? 'free' : 'held'));
  return (
    <span role="img" aria-label={`${machine.name}: ${machine.running} of ${machine.slots} ${jobsOf(machine.slots)}`} className={cn('flex min-w-0 gap-0.5', className)}>
      {pips.map((kind, index) => (
        <i key={index} className={cn('h-2.5 w-1.5 rounded-xs', kind === 'used' && 'bg-info', kind === 'free' && 'bg-foreground/15', kind === 'held' && 'ring-1 ring-inset ring-foreground/20')} />
      ))}
    </span>
  );
}

/** The whole fleet at a glance: machines online, jobs running across projects with every machine's slots, and the one thing to look at next. */
export function FleetHeader({ fleet, machines, onAttention }: { readonly fleet: Fleet; readonly machines: readonly Machine[]; readonly onAttention: (attention: Attention) => void }) {
  const first = fleet.attention[0];
  const more = fleet.attention.length - 1;
  return (
    <div role="group" aria-label="All machines at a glance" className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2 border-b border-hairline px-4 py-2.5 tabular-nums md:px-6">
      <span className="flex items-center gap-2"><StatusIcon tone="completed" size={14} /><span><b className="font-semibold">{fleet.online} / {fleet.total}</b> online</span></span>
      <span className="flex min-w-0 items-center gap-2">
        <span><b className="font-semibold">{fleet.running}</b> active {jobsOf(fleet.running)}{fleet.projects > 0 && ` across ${fleet.projects} ${fleet.projects === 1 ? 'project' : 'projects'}`}</span>
        <span className="flex min-w-0 flex-wrap gap-2 max-md:hidden">
          {machines.filter((machine) => machine.online && machine.baseSlots > 0).map((machine) => <SlotPips key={machine.key} machine={machine} />)}
        </span>
      </span>
      <span className="flex-1" />
      {first === undefined ? <span className="small text-muted-foreground">Nothing needs you</span> : (
        <button
          type="button"
          onClick={() => onAttention(first)}
          className="inline-flex h-7 max-w-full cursor-pointer items-center gap-1.5 rounded-md bg-warning/12 pr-2 pl-2.5 text-xs font-medium text-warning outline-none hover:bg-warning/18 focus-visible:outline-2 focus-visible:outline-primary"
        >
          <Icon name="triangle-alert" size={14} />
          <span className="truncate">{first.name} · {first.reason}{more > 0 && ` (+${more} more)`}</span>
          <Icon name="chevron-right" size={14} />
        </button>
      )}
    </div>
  );
}
