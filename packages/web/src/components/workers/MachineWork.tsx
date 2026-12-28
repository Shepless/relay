import { formatBytes } from '../files-grouping';
import { SectionLabel } from './SectionLabel';
import { Badge, Monogram } from '../relay/Badge';
import { Progress } from '../relay/Form';
import { duration, elapsed, useNow } from '../SliceStepTrack';
import { jobsOf, THROTTLE_WORDS, type CachedEnv, type LiveJob, type LocalHost, type Machine } from './model';

const gb = (memoryMb: number): string => (memoryMb / 1024).toFixed(1);

/** What the machine is working on now: each job's project, title, step and a live clock, or why nothing is running. */
export function RunningNow({ machine }: { readonly machine: Machine }) {
  const now = useNow(machine.liveJobs.length > 0);
  const { liveJobs } = machine;
  return (
    <section aria-label="Running now" className="flex min-w-0 flex-col">
      <SectionLabel count={liveJobs.length}>Running now</SectionLabel>
      {liveJobs.length === 0 ? <p className="small py-2 text-muted-foreground">{idleNote(machine)}</p> : (
        <ul className="flex min-w-0 flex-col">
          {liveJobs.map((job) => <JobRow key={`${job.projectId}:${job.title}:${job.startedAt}`} job={job} now={now} />)}
        </ul>
      )}
    </section>
  );
}

function idleNote({ online, paused, revoked, slots, running }: Machine): string {
  if (!online || revoked) return 'Nothing running. New work goes to your other machines until it is back.';
  if (running > 0) return `${running} ${jobsOf(running)} running; details appear once they report in.`;
  return paused ? 'Idle. No new jobs while paused.' : `Idle. Ready for up to ${slots} ${jobsOf(slots)}; Relay sends work here on its own.`;
}

function JobRow({ job, now }: { readonly job: LiveJob; readonly now: number }) {
  return (
    <li className="grid min-h-10 min-w-0 grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 border-t border-edge py-1.5 first:border-t-0 md:grid-cols-[1.5rem_7rem_minmax(0,1fr)_auto_3.75rem]">
      <Monogram name={job.projectName} />
      <span className="small col-start-2 row-start-2 min-w-0 truncate text-muted-foreground md:col-start-2 md:row-start-1">{job.projectName}</span>
      <span className="label col-start-2 row-start-1 min-w-0 truncate md:col-start-3">{job.title}</span>
      <Badge className="col-start-3 row-start-1 justify-self-end md:col-start-4">{job.step}</Badge>
      <span className="small col-start-3 row-start-2 text-right tabular-nums text-muted-foreground md:col-start-5 md:row-start-1">{elapsed(now - job.startedAt)}</span>
    </li>
  );
}

function Stat({ label, value, note }: { readonly label: string; readonly value: string; readonly note?: string | null | undefined }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-4 py-3">
      <span className="small text-muted-foreground">{label}</span>
      <span className="label tabular-nums">{value}</span>
      {note != null && <span className="small text-muted-foreground">{note}</span>}
    </div>
  );
}

function Meter({ label, value, note, percent, warnAt }: { readonly label: string; readonly value: string; readonly note?: string | null | undefined; readonly percent: number | null; readonly warnAt?: number }) {
  return (
    <div>
      <Stat label={label} value={value} note={note} />
      {percent !== null && <Progress variant="meter" value={percent} {...(warnAt !== undefined && { warnAt })} aria-label={`${label} use`} className="mx-4 mb-3" />}
    </div>
  );
}

/** Why jobs at once is below its base, and how many are free, in one short note. */
function slotNoteOf({ paused, slots, running, baseSlots, throttleReason }: Machine): string | null {
  if (paused) return 'No new jobs while paused';
  const free = Math.max(0, slots - running);
  const lowered = baseSlots > slots && throttleReason !== undefined ? `Lowered from ${baseSlots}, ${THROTTLE_WORDS[throttleReason]}` : null;
  return [free > 0 ? `${free} free` : null, lowered].filter(Boolean).join(' · ') || null;
}

/** CPU, RAM and how many jobs it runs at once as meters, with why that number is lower than its base; the main host adds how long it has run and its disk. */
export function LoadCard({ machine }: { readonly machine: Machine }) {
  const { telemetry, capabilities, slots, running } = machine;
  if (!machine.online || machine.revoked) {
    return <p className="small rounded-lg border border-edge bg-card px-4 py-3 text-muted-foreground">No live readings. CPU, RAM and jobs come back when the machine does.</p>;
  }
  const memPercent = telemetry === null ? null : Math.round((telemetry.memUsedMb / telemetry.memTotalMb) * 100);
  const cpu = telemetry === null ? null : Math.round(telemetry.cpuPercent);
  return (
    <section aria-label="Load" className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-edge bg-card">
      <div className="grid min-w-0 grid-cols-1 divide-y divide-edge md:grid-cols-3 md:divide-x md:divide-y-0">
        <Meter label="CPU" value={cpu === null ? '—' : `${cpu}%`} note={capabilities ? `${capabilities.cpuCores} cores` : null} percent={cpu} />
        <Meter label="RAM" value={telemetry === null ? '—' : `${gb(telemetry.memUsedMb)} / ${gb(telemetry.memTotalMb)} GB`} note={memPercent === null ? null : `${memPercent}% used`} percent={memPercent} />
        <Meter label="Jobs at once" value={`${running} / ${slots}`} note={slotNoteOf(machine)} percent={slots === 0 ? 0 : (running / slots) * 100} warnAt={101} />
      </div>
      {machine.host !== null && <HostStats host={machine.host} />}
    </section>
  );
}

/** How long the main computer has run, the disk left and how many project engines are awake. */
function HostStats({ host: { uptimeMs, activeEngines, totalEngines, disk } }: { readonly host: LocalHost }) {
  const stats = [
    uptimeMs === undefined ? null : ['Running for', duration(uptimeMs)],
    disk === undefined ? null : ['Free disk', `${formatBytes(disk.freeBytes)} of ${formatBytes(disk.totalBytes)}`],
    activeEngines === undefined ? null : ['Projects awake', totalEngines === undefined ? `${activeEngines}` : `${activeEngines} of ${totalEngines}`],
  ].filter((stat): stat is [string, string] => stat !== null);
  if (stats.length === 0) return null;
  return (
    <dl aria-label="Main server stats" className="small flex min-w-0 flex-wrap gap-x-7 gap-y-1 border-t border-edge px-4 py-2.5 tabular-nums">
      {stats.map(([label, value]) => (
        <div key={label} className="flex gap-2"><dt className="text-muted-foreground">{label}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  );
}

interface SavedProject {
  readonly id: string;
  readonly name: string | undefined;
  readonly key: string;
  readonly versions: number;
  readonly sizeBytes: number;
}

/** One entry per project: each cached revision of its tools counts toward the size, and the count shows once there is more than one. */
function groupSavedTools(envs: readonly CachedEnv[]): SavedProject[] {
  const projects = new Map<string, SavedProject>();
  for (const env of envs) {
    const id = env.projectId ?? env.projectName ?? env.key;
    const seen = projects.get(id);
    projects.set(id, seen
      ? { ...seen, name: seen.name ?? env.projectName, versions: seen.versions + 1, sizeBytes: seen.sizeBytes + env.sizeBytes }
      : { id, name: env.projectName, key: env.key, versions: 1, sizeBytes: env.sizeBytes });
  }
  return [...projects.values()];
}

/** Project tools this machine already downloaded, so those projects start straight away here. */
export function SavedProjectTools({ envs }: { readonly envs: readonly CachedEnv[] }) {
  const projects = groupSavedTools(envs);
  return (
    <section aria-label="Saved project tools" className="flex min-w-0 flex-col">
      <SectionLabel count={projects.length === 0 ? 'None yet' : projects.length}>Saved project tools</SectionLabel>
      <p className="small pb-1 text-muted-foreground">
        {projects.length === 0 ? 'Relay saves a project’s tools here the first time that project runs on this machine.' : 'Already downloaded, so these projects start straight away on this machine.'}
      </p>
      <ul className="flex min-w-0 flex-col">
        {projects.map((project) => (
          <li key={project.id} className="grid min-h-9 min-w-0 grid-cols-[1.5rem_minmax(0,1fr)_auto_auto] items-center gap-x-3 border-t border-edge py-1 first:border-t-0 md:grid-cols-[1.5rem_7rem_minmax(0,1fr)_auto_4rem]">
            <Monogram name={project.name ?? project.key} />
            <span className="label min-w-0 truncate md:col-start-2">{project.name ?? 'Project'}</span>
            <span className="small hidden min-w-0 truncate text-muted-foreground tabular-nums md:block">{project.versions > 1 ? `${project.versions} versions` : project.key}</span>
            <Badge variant="outline">Ready</Badge>
            <span className="small text-right tabular-nums text-muted-foreground">{formatBytes(project.sizeBytes)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
