import { Badge, Monogram } from '../relay/Badge';
import { Chip } from '../relay/Extras';
import { Progress } from '../relay/Form';
import { Icon } from '../relay/Icon';
import { Rail, RailItem } from '../relay/Templates';
import { StatusIcon } from '../relay/Status';
import { jobsOf, projectNamesOf, type Machine } from './model';

const MAX_PHONE_JOBS = 3;

/** On a phone the card carries the live work itself, since the list is all the owner sees until a card is opened. */
function PhoneJobs({ machine }: { readonly machine: Machine }) {
  if (machine.liveJobs.length === 0) return null;
  return (
    <ul aria-label={`Live work on ${machine.name}`} className="flex flex-col gap-1 pl-6 md:hidden">
      {machine.liveJobs.slice(0, MAX_PHONE_JOBS).map((job) => (
        <li key={`${job.projectId}:${job.title}:${job.startedAt}`} className="small flex min-w-0 items-center gap-2">
          <Monogram name={job.projectName} />
          <span className="min-w-0 flex-1 truncate">{job.title}</span>
          <Badge>{job.step}</Badge>
        </li>
      ))}
      {machine.liveJobs.length > MAX_PHONE_JOBS && <li className="small text-muted-foreground">+{machine.liveJobs.length - MAX_PHONE_JOBS} more</li>}
    </ul>
  );
}

function Gauges({ machine }: { readonly machine: Machine }) {
  const { telemetry } = machine;
  if (telemetry === null || !machine.online) return null;
  return (
    <div className="grid grid-cols-2 gap-3 pl-6 text-[11px] tabular-nums text-muted-foreground">
      <Gauge label="CPU" percent={Math.round(telemetry.cpuPercent)} />
      <Gauge label="RAM" percent={Math.round((telemetry.memUsedMb / telemetry.memTotalMb) * 100)} />
    </div>
  );
}

/** One row of the machine list: name, status, jobs, the projects it is working on and its CPU and RAM. */
function MachineRow({ machine, selected, serverUpdate, onSelect }: { readonly machine: Machine; readonly selected: boolean; readonly serverUpdate: boolean; readonly onSelect: () => void }) {
  const projects = projectNamesOf(machine);
  return (
    <RailItem selected={selected} onClick={onSelect}>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name={machine.main ? 'monitor' : 'server'} size={14} className="text-muted-foreground" />
          <span className="label min-w-0 truncate">{machine.name}</span>
          {machine.main && <Chip>Main</Chip>}
          {machine.online && <span className="small ml-auto shrink-0 tabular-nums text-muted-foreground"><b className="font-semibold text-foreground">{machine.running}</b> / {machine.slots} {jobsOf(machine.slots)}</span>}
        </div>
        <div className="small flex min-w-0 items-center gap-2 pl-6 text-muted-foreground">
          <StatusIcon tone={machine.status.tone} size={14} animate={false} />
          <span className="truncate">{machine.status.label}</span>
          {serverUpdate && <span className="ml-auto inline-flex shrink-0 items-center gap-1 font-medium text-warning"><Icon name="download" size={12} />Update</span>}
        </div>
        {projects.length > 0 && <span className="small truncate pl-6 text-muted-foreground max-md:hidden">{projects.join(', ')}</span>}
        <PhoneJobs machine={machine} />
        <Gauges machine={machine} />
      </div>
    </RailItem>
  );
}

function Gauge({ label, percent }: { readonly label: string; readonly percent: number }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span>{label}</span>
      <Progress variant="meter" value={percent} aria-label={`${label} use`} className="flex-1" />
      <span className="min-w-6 text-right">{percent}%</span>
    </span>
  );
}

/** The machines, the main computer first; the rail keyboard-moves between them and, on a phone, each row pushes its detail page. */
export function MachineRail({ machines, selectedKey, updatable, onSelect }: { readonly machines: readonly Machine[]; readonly selectedKey: string | null; readonly updatable: ReadonlySet<string>; readonly onSelect: (key: string) => void }) {
  return (
    <Rail label="Machines" count={machines.length}>
      {machines.map((machine) => <MachineRow key={machine.key} machine={machine} selected={machine.key === selectedKey} serverUpdate={updatable.has(machine.key)} onSelect={() => onSelect(machine.key)} />)}
    </Rail>
  );
}
