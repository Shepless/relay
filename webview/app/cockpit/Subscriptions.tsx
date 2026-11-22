import { limitTone } from '../../../src/shared/limits';
import { Button } from '../Button';
import type { Subscription } from '../../../src/shared/contracts/subscriptions';
import type { UsageRow } from '../../../src/shared/contracts/usage';
import type { Bridge } from '../bridge';
import { Icon, RelayMark } from '../ui';

/** (a bar's colour comes from how its limit stands: src/shared/limits.ts) */
const tone = (row: UsageRow) => ({ bad: 'full', needs: 'high', none: '' } as const)[limitTone(row, Date.now()) ?? 'none'];
/** The limit closest to running out: what a subscription's one-line summary shows. */
export const tightest = (limits: UsageRow[]): UsageRow | undefined => [...limits].sort((a, b) => b.usedPercent - a.usedPercent)[0];
const when = (at: number) => new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

export function LimitBar({ row }: { row: UsageRow }) {
  return (
    <div className="limit">
      <span className="limit-name">
        {row.label}
        {row.resetsAt ? ` · starts again ${when(row.resetsAt)}` : ''}
      </span>
      <span className="limit-value">{Math.round(row.usedPercent)}%</span>
      <span className={`bar ${tone(row)}`} role="progressbar" aria-valuenow={Math.round(row.usedPercent)} aria-valuemin={0} aria-valuemax={100} aria-label={row.label}>
        <i style={{ width: `${Math.min(100, Math.max(0, row.usedPercent))}%` }} />
      </span>
    </div>
  );
}

export interface SubscriptionActions {
  /** Moves the tool to a version (the listed one when none is given). It is tried first. */
  update(name: string, version?: string): void;
  refresh(kind: string): void;
  readModels(name: string): void;
  signIn(name: string): void;
  edit(): void;
  remove(name: string): void;
}

/** What can be done with a subscription, through the host: the same wherever its card is shown. */
export function subActions(bridge: Pick<Bridge, 'host' | 'request'>, refresh?: (kind?: string) => void): SubscriptionActions {
  return {
    update: (name, version) => void bridge.host('host.subs.update', { name, ...(version ? { version } : {}) }),
    refresh: refresh ?? ((kind) => void bridge.request('usage.refresh', kind ? { runnerKind: kind } : {})),
    readModels: (name) => void bridge.host('host.subs.readModels', { name }),
    signIn: (name) => void bridge.host('host.subs.signIn', { name }),
    edit: () => void bridge.host('host.subs.edit', {}),
    remove: (name) => void bridge.host('host.subs.remove', { name }),
  };
}

/**
 * Which version of the tool is in use, said plainly, with the one thing to do about it: nothing
 * when it is up to date, "Update" when a newer tested version is there, or "stay on a tested
 * version" when it takes every release as it comes.
 */
export function VersionBlock({ sub, actions }: { sub: Subscription; actions: SubscriptionActions }) {
  const { kind, current, available, trying, note } = sub.version;
  const busy = trying !== null;
  return (
    <div className="sub-section">
      <div className="k-label">Version</div>
      {busy ? (
        <div className="version-line">
          <RelayMark />
          <span>
            Trying {trying === 'latest' ? 'the newest version' : trying}… The first time can take a minute. {sub.name} keeps working on its current version meanwhile.
          </span>
        </div>
      ) : kind === 'own' ? (
        <div className="version-line">
          <Icon name="info" />
          <span>{sub.name} looks after its own updates. There is nothing to do here.</span>
        </div>
      ) : kind === 'newest' ? (
        <>
          <div className="version-line warn">
            <Icon name="warning" />
            <span>Always the newest version, downloaded the moment it is released. If a release is faulty, {sub.name} stops working until it is fixed.</span>
          </div>
          {available ? (
            <Button variant="primary" onClick={() => actions.update(sub.name, available)}>
              <Icon name="shield" /> Stay on {available}, the tested version
            </Button>
          ) : null}
        </>
      ) : available ? (
        <>
          <div className="version-line">
            <Icon name="arrow-circle-up" />
            <span>
              You are on <b>{current}</b>. Version <b>{available}</b> is available.
            </span>
          </div>
          <Button variant="primary" onClick={() => actions.update(sub.name, available)}>
            <Icon name="cloud-download" /> Update to {available}
          </Button>
          <div className="sub-note spaced">Relay tries the new version first and only switches if it starts. If it does not, nothing changes.</div>
        </>
      ) : (
        <div className="version-line good">
          <Icon name="pass-filled" />
          <span>
            Version <b>{current}</b>. Up to date. It stays on this version until you choose to update.
          </span>
        </div>
      )}
      {note && !busy ? (
        <div className={`version-note${note.bad ? ' bad' : ''}`} role="status">
          <Icon name={note.bad ? 'error' : 'pass'} />
          <span>{note.text}</span>
          {note.undo ? (
            <Button variant="link" onClick={() => actions.update(sub.name, note.undo as string)}>
              Go back to {note.undo === 'latest' ? 'always the newest' : note.undo}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
