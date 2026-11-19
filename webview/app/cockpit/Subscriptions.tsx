import { useEffect, useState } from 'react';
import type { Subscription } from '../../../src/shared/contracts/subscriptions';
import type { UsageRow } from '../../../src/shared/contracts/usage';
import type { Bridge } from '../bridge';
import { Icon } from '../ui';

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
  refresh(kind: string): void;
  readModels(name: string): void;
  signIn(name: string): void;
  edit(): void;
  remove(name: string): void;
}

/** One subscription: a single line until it is opened, then its usage in full, its models, who runs on it, and what can be done with it. */
export function SubscriptionCard({ sub, reading, actions, open = false }: { sub: Subscription; reading: boolean; actions: SubscriptionActions; open?: boolean }) {
  const top = tightest(sub.limits);
  return (
    <details className="sub" open={open}>
      <summary>
        <Icon name={KIND_ICON[sub.kind] ?? 'plug'} />
        <span className="sub-name">{sub.name}</span>
        {sub.open ? (
          <span className="pill tone-working">
            {sub.open} open {sub.open === 1 ? 'chat' : 'chats'}
          </span>
        ) : null}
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
  const [subs, setSubs] = useState<Subscription[] | undefined>();
  const [reading, setReading] = useState(false);
  useEffect(() => {
    const load = () => void bridge.host('host.subs.get', {}).then((answer) => answer.ok && setSubs(answer.value));
    load();
    let waiting = 0;
    const offTeam = bridge.onTeam(load);
    // (usage and open chats change in the store)
    const offChanges = bridge.onChanges((events) => {
      if (events.some((event) => event.table === 'usage_limits' || event.table === 'sessions')) {
        waiting ||= window.setTimeout(() => {
          waiting = 0;
          load();
        }, 500);
      }
    });
    return () => {
      offTeam();
      offChanges();
    };
  }, [bridge]);
  if (!subs) {
    return <p className="empty">Loading…</p>;
  }
  const refresh = (runnerKind?: string) => {
    setReading(true);
    void bridge.request('usage.refresh', runnerKind ? { runnerKind } : {}).finally(() => setReading(false));
  };
  const actions: SubscriptionActions = {
    refresh,
    readModels: (name) => void bridge.host('host.subs.readModels', { name }),
    signIn: (name) => void bridge.host('host.subs.signIn', { name }),
    edit: () => void bridge.host('host.subs.edit', {}),
    remove: (name) => void bridge.host('host.subs.remove', { name }),
  };
  return (
    <>
      <div className="top-actions">
        <button type="button" className="btn sm primary" onClick={() => void bridge.host('host.subs.add', {})}>
          <Icon name="add" /> Add subscription
        </button>
        <button type="button" className="btn sm" disabled={reading} onClick={() => refresh()}>
          <Icon name="refresh" /> {reading ? 'Reading…' : 'Read usage again'}
        </button>
      </div>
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
