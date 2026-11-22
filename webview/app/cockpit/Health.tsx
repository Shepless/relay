import type { HealthReport } from '../../../src/shared/contracts/health';
import { useQuery } from '../query';
import type { Bridge } from '../bridge';

/** What Relay last noticed about itself, read again whenever the host says it looked. */
export function useHealth(bridge: Bridge): { report: HealthReport | undefined; copy(): void; clear(): void } {
  const report = useQuery(bridge, async () => {
    const answer = await bridge.host('host.health.get', {});
    return answer.ok ? answer.value : undefined;
  }, { topics: ['health'] }).value;
  return {
    report,
    copy: () => void bridge.host('host.health.copy', {}),
    clear: () => void bridge.host('host.health.clear', {}),
  };
}
