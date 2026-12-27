import { Workers as WorkerMachines } from '../components/Workers';

/** System settings' Workers section (`?settings=workers`): every machine Relay runs work on, in the modal's own scroller. */
export function Workers() {
  return (
    <div className="chat-scroll flex min-h-0 flex-1 flex-col overflow-y-auto p-4 md:px-6 md:pt-5 md:pb-6">
      <WorkerMachines />
    </div>
  );
}
