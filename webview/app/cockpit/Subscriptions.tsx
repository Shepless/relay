import { useState } from 'react';
import { Feedback, useFeedback } from '../feedback';
import type { Subscription } from '../../../src/shared/contracts/subscriptions';
import type { UsageRow } from '../../../src/shared/contracts/usage';
import { useQuery } from '../query';
import type { Bridge } from '../bridge';
import { Icon, RelayMark } from '../ui';

const KIND_ICON: Record<string, string> = { claude: 'sparkle', antigravity: 'rocket', codex: 'terminal', generic: 'plug' };
const tone = (percent: number) => (percent >= 90 ? 'full' : percent >= 70 ? 'high' : '');
/** The limit closest to running out: what a subscription's one-line summary shows. */
export const tightest = (limits: UsageRow[]): UsageRow | undefined => [...limits].sort((a, b) => b.usedPercent - a.usedPercent)[0];
const when = (at: number) => new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

export function LimitBar({ row }: { row: UsageRow }) {
  return (
    <div className="limit">
      <span className="limit-label">
        {row.label}
        {row.resetsAt ? ` · starts again ${when(row.resetsAt)}` : ''}
      </span>
      <span className="limit-value">{Math.round(row.usedPercent)}%</span>
      <span className={`bar ${tone(row.usedPercent)}`} role="progressbar" aria-valuenow={Math.round(row.usedPercent)} aria-valuemin={0} aria-valuemax={100} aria-label={row.label}>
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
      <div className="sub-label">Version</div>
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
            <button type="button" className="btn sm primary" onClick={() => actions.update(sub.name, available)}>
              <Icon name="shield" /> Stay on {available}, the tested version
            </button>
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
          <button type="button" className="btn sm primary" onClick={() => actions.update(sub.name, available)}>
            <Icon name="cloud-download" /> Update to {available}
          </button>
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
            <button type="button" className="link" onClick={() => actions.update(sub.name, note.undo as string)}>
              Go back to {note.undo === 'latest' ? 'always the newest' : note.undo}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** One subscription: a single line until it is opened, then its usage in full, its models, who runs on it, and what can be done with it. */
export function SubscriptionCard({ sub, reading, actions, open = false }: { sub: Subscription; reading: boolean; actions: SubscriptionActions; open?: boolean }) {
  const top = tightest(sub.limits);
  return (
    <details className="sub" open={open}>
      <summary>
        <Icon name={KIND_ICON[sub.kind] ?? 'plug'} />
        <span className="sub-name">{sub.name}</span>
        {sub.working ? <span className="pill tone-working">{sub.working} working</span> : null}
        {sub.version.trying ? <span className="pill tone-working">Updating…</span> : sub.version.kind === 'fixed' && sub.version.available ? <span className="pill tone-waiting">Update available</span> : null}
        <span className="spacer" />
        {top ? (
          <span className="sub-top" title={`${top.label}: ${Math.round(top.usedPercent)}% used`}>
            <span className={`bar ${tone(top.usedPercent)}`}>
              <i style={{ width: `${Math.min(100, Math.max(0, top.usedPercent))}%` }} />
            </span>
            <b>{Math.round(top.usedPercent)}%</b>
          </span>
        ) : (
          <span className="hint">{sub.usageSupported ? 'usage not read yet' : 'usage not reported'}</span>
        )}
      </summary>
      <div className="sub-body">
        {sub.account && (sub.account.email || sub.account.plan || sub.account.label) ? (
          <div className="sub-account" title="Who this AI tool says is signed in">
            <Icon name="account" /> {[sub.account.label, sub.account.email, sub.account.plan ? `${sub.account.plan} plan` : null].filter(Boolean).join(' · ')}
          </div>
        ) : null}
        <VersionBlock sub={sub} actions={actions} />
        <div className="sub-section">
          <div className="sub-label">
            Usage
            {sub.usageSupported ? (
              <button type="button" className="icon-btn" title="Read usage again. This costs nothing." aria-label={`Read the usage of ${sub.name} again`} disabled={reading} onClick={() => actions.refresh(sub.kind)}>
                <Icon name="refresh" />
              </button>
            ) : null}
          </div>
          {sub.limits.length ? sub.limits.map((row) => <LimitBar key={row.label} row={row} />) : <div className="sub-note">{sub.usageSupported ? (reading ? 'Reading…' : 'Not read yet.') : `${sub.name} does not tell Relay how much is used.`}</div>}
        </div>
        <div className="sub-section">
          <div className="sub-label">
            Models
            <button type="button" className="icon-btn" title="Ask it again what models it offers. This costs nothing." aria-label={`Read the models of ${sub.name} again`} disabled={sub.modelsState === 'reading'} onClick={() => actions.readModels(sub.name)}>
              <Icon name="refresh" />
            </button>
          </div>
          {sub.models.length ? (
            <div className="tags">
              {sub.models.map((model) => (
                <span key={model.id} className="tag" title={model.id}>
                  {model.label}
                </span>
              ))}
            </div>
          ) : (
            <div className="sub-note">{sub.modelsState === 'reading' ? 'Asking it what models it offers…' : sub.modelsState === 'failed' ? 'It could not be asked what models it offers. It may need signing in: press Sign in below, then the refresh button here.' : 'Not read yet. Press the refresh button here to ask it now.'}</div>
          )}
        </div>
        <div className="sub-section">
          <div className="sub-label">Agents on it</div>
          {sub.agents.length ? (
            <div className="tags">
              {sub.agents.map((agent) => (
                <span key={agent} className="tag">
                  {agent}
                </span>
              ))}
            </div>
          ) : (
            <div className="sub-note">No agent runs on it yet.</div>
          )}
        </div>
        <div className="sub-section">
          <div className="sub-label">Started with</div>
          <code className="command">{sub.command}</code>
        </div>
        <div className="sub-actions">
          <button type="button" className="btn sm" onClick={() => actions.signIn(sub.name)}>
            <Icon name="key" /> Sign in
          </button>
          <button type="button" className="btn sm" onClick={actions.edit}>
            <Icon name="settings-gear" /> Edit
          </button>
          <button type="button" className="btn sm danger" onClick={() => actions.remove(sub.name)}>
            <Icon name="trash" /> Remove
          </button>
        </div>
      </div>
    </details>
  );
}

/** The Subscriptions tab: the AI tools Relay runs agents on. Add and remove them here, and see how much of each is used. */
export function SubscriptionsTab({ bridge }: { bridge: Bridge }) {
  const [reading, setReading] = useState(false);
  const feedback = useFeedback();
  // (usage, and which agents are at work, change in the store)
  const subs = useQuery(bridge, async () => {
    const answer = await bridge.host('host.subs.get', {});
    return answer.ok ? answer.value : undefined;
  }, { topics: ['subs', 'team'], tables: ['usage_limits', 'sessions'], everyMs: 500 }).value;
  if (!subs) {
    return <p className="empty">Loading…</p>;
  }
  const refresh = (runnerKind?: string) => {
    setReading(true);
    void bridge.request('usage.refresh', runnerKind ? { runnerKind } : {}).finally(() => setReading(false));
  };
  const actions = subActions(bridge, refresh);
  return (
    <>
      <div className="top-actions">
        <button type="button" className="btn sm primary" onClick={() => void bridge.host('host.subs.add', {}).then((answer) => feedback.tell(answer))}>
          <Icon name="add" /> Add subscription
        </button>
        <button type="button" className="btn sm" disabled={reading} onClick={() => refresh()}>
          <Icon name="refresh" /> {reading ? 'Reading…' : 'Read usage again'}
        </button>
      </div>
      <Feedback said={feedback.said} />
      {subs.length ? (
        <div className="subs">
          {subs.map((sub) => (
            <SubscriptionCard key={sub.name} sub={sub} reading={reading} actions={actions} />
          ))}
        </div>
      ) : (
        <div className="empty-card">
          <div className="empty-card-head">
            <Icon name="plug" /> No subscriptions yet
          </div>
          <span>A subscription is an AI tool, such as Claude Code, that Relay runs agents on. Add one to start.</span>
        </div>
      )}
    </>
  );
}
