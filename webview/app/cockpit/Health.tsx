import type { HealthReport } from '../../../src/shared/contracts/health';
import type { Bridge } from '../bridge';
import { useView } from '../views';

/** What Relay last noticed about itself, read again whenever the host says it looked. */
export function useHealth(bridge: Bridge, active = true): { report: HealthReport | undefined; copy(): void; clear(): void } {
  const report = useView<HealthReport>(bridge, active ? 'health' : 'none');
  return {
    report,
    copy: () => void bridge.host('host.health.copy', {}),
    clear: () => void bridge.host('host.health.clear', {}),
  };
}
