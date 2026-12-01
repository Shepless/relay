import { useFeedback, type Said } from '../feedback';
import type { ProjectSetup } from '../../../src/shared/contracts/projectSetup';
import type { Bridge } from '../bridge';
import { useView } from '../views';

/** What Relay checked about the project, kept up to date: read again when the host says something changed. */
export function useSetup(bridge: Bridge, active = true): { setup: ProjectSetup | undefined; said: Said; fix(id: string): void; hide(): void } {
  const setup = useView<ProjectSetup>(bridge, active ? 'setup' : 'none');
  // (an old problem is not shown again when the card is put away)
  const feedback = useFeedback();
  return {
    setup,
    said: feedback.said,
    fix: (id) => void bridge.host('host.setup.fix', { id }).then((answer) => feedback.tell(answer)),
    hide: () => (feedback.clear(), void bridge.host('host.setup.hide', {})),
  };
}
