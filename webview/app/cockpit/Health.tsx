import { useEffect, useState } from 'react';
import type { HealthReport } from '../../../src/shared/contracts/health';
import type { Bridge } from '../bridge';
import { Icon, ago } from '../ui';

/** What Relay last noticed about itself, read again whenever the host says it looked. */
export function useHealth(bridge: Bridge): { report: HealthReport | undefined; copy(): void; clear(): void } {
  const [report, setReport] = useState<HealthReport | undefined>();
  useEffect(() => {
    const load = () => void bridge.host('host.health.get', {}).then((answer) => answer.ok && setReport(answer.value));
    load();
    return bridge.on('health', load);
  }, [bridge]);
  return {
    report,
    copy: () => void bridge.host('host.health.copy', {}),
    clear: () => void bridge.host('host.health.clear', {}),
  };
}

/**
 * On the Dashboard while Relay's last look at itself found something: what, in plain words, with a
 * report to copy into an issue. Problems first. Nothing here is sent anywhere.
 */
export function HealthCard({ report, now, onCopy, onClear }: { report: HealthReport; now: number; onCopy(): void; onClear(): void }) {
  if (!report.now.length) {
    return null;
  }
  const findings = [...report.now].sort((a, b) => Number(b.severity === 'problem') - Number(a.severity === 'problem'));
  const problems = findings.filter((finding) => finding.severity === 'problem').length;
  return (
    <section className="dz health" aria-label="Relay noticed something">
      <div className="dz-head">
        <h2>{problems ? `Relay noticed ${problems === 1 ? 'a problem' : `${problems} problems`}` : 'Relay noticed something worth a look'}</h2>
        <span className="spacer" />
        <button type="button" className="btn sm" title="A report with ids, counts and times only, to paste into an issue" onClick={onCopy}>
          <Icon name="copy" /> Copy report
        </button>
        <button type="button" className="link" onClick={onClear}>
          Dismiss
        </button>
      </div>
      {findings.map((finding) => (
        <div key={`${finding.kind}:${finding.ids.join(',')}`} className={`setup-row tone-${finding.severity === 'problem' ? 'failed' : 'waiting'}`}>
          <Icon name={finding.severity === 'problem' ? 'error' : 'warning'} />
          <div className="setup-text">
            <b>{finding.what}</b>
            <span>
              {finding.count > 1 ? `${finding.count} times · ` : ''}
              {ago(finding.at, now)} · {finding.ids.join(', ')}
            </span>
          </div>
        </div>
      ))}
      <p className="hint">Kept on this computer only. Copy the report to share it.</p>
    </section>
  );
}
