import { Workers as WorkerMachines } from '../components/Workers';

/** System settings' Workers section (`?settings=workers`): the fleet command centre, which scrolls its own panes inside the wide modal. */
export function Workers() {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <WorkerMachines />
    </div>
  );
}
