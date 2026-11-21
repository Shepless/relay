import { Button, IconButton } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { About, Bar, Chip, Empty, Label, ListHead, Menu, Panel } from '../kit';
import { useState } from 'react';
import type { Subscription } from '../../../src/shared/contracts/subscriptions';
import { LimitBar, VersionBlock, tightest, type SubscriptionActions } from '../cockpit/Subscriptions';
import { ago } from '../ui';
import type { Status } from './status';

/** Where one subscription stands: a limit reached is a problem, one nearly reached needs you, agents at work are working. */
export function subStatus(sub: Subscription): Status {
  if (sub.limits.some((row) => row.status === 'rejected' || row.usedPercent >= 100)) {
    return 'prob';
  }
  if ((tightest(sub.limits)?.usedPercent ?? 0) >= 85) {
    return 'needs';
  }
  return sub.working ? 'work' : sub.limits.length ? 'done' : 'idle';
}

/** Where they all stand together: the worst of them. */
export function subsStatus(subs: Subscription[]): Status {
  const all = subs.map(subStatus);
  return (['prob', 'needs', 'work', 'done'] as const).find((status) => all.includes(status)) ?? 'idle';
}

const MARK: Record<Status, 'bad' | 'needs' | 'work' | 'done' | 'next'> = { prob: 'bad', needs: 'needs', work: 'work', done: 'done', idle: 'next', skip: 'next' };
const byFullest = (subs: Subscription[]) => [...subs].sort((a, b) => (tightest(b.limits)?.usedPercent ?? -1) - (tightest(a.limits)?.usedPercent ?? -1));

/**
 * Subscriptions, as the list of its section: one panel for each AI tool Relay runs agents on, the closest to its
 * limit first. A panel's header says how full it is; open, it shows every allowance and who runs on it. Its name
 * opens its own page in the middle.
 */
export function SubsList({ subs, selected, onPick, onAdd, reading }: { subs: Subscription[] | undefined; selected: string | undefined; onPick(name: string): void; onAdd(): void; reading: boolean }) {
  const [shut, setShut] = useState<ReadonlySet<string>>(() => new Set());
  return (
    <>
      <ListHead title="Subscriptions" action={<Button icon="add" onClick={onAdd}>Add</Button>} />
      {!subs ? <Empty>Loading…</Empty> : null}
      {subs && !subs.length ? <Empty>A subscription is an AI tool, such as Claude Code, that Relay runs agents on. Add one to start.</Empty> : null}
      {byFullest(subs ?? []).map((sub) => {
        const top = tightest(sub.limits);
        const used = top ? Math.round(top.usedPercent) : undefined;
        return (
          <Panel
            key={sub.name}
            title={sub.name}
            mark={<span className={`k-mark k-mark-${MARK[subStatus(sub)]}`} aria-hidden="true" />}
            open={!shut.has(sub.name)}
            onToggle={() => setShut((current) => new Set(current.has(sub.name) ? [...current].filter((other) => other !== sub.name) : [...current, sub.name]))}
            onTitle={() => onPick(sub.name)}
            current={selected === sub.name}
            bar={top ? <Bar value={top.usedPercent} of={100} tone={top.usedPercent >= 90 ? 'bad' : top.usedPercent >= 70 ? 'needs' : undefined} says={`${top.label}: ${used}% used`} /> : null}
            hint={used !== undefined ? `${used}% used` : sub.usageSupported ? (reading ? 'reading…' : 'not read yet') : 'not reported'}
          >
            <div className="sub-limits">
              {sub.working || sub.version.trying || (sub.version.kind === 'fixed' && sub.version.available) ? (
                <div className="k-line">
                  {sub.working ? <Chip tone="work" spin>{sub.working} working</Chip> : null}
                  {sub.version.trying ? <Chip tone="work" spin>Updating</Chip> : sub.version.kind === 'fixed' && sub.version.available ? <Chip tone="needs">Update available</Chip> : null}
                </div>
              ) : null}
              {sub.limits.length ? [...sub.limits].sort((a, b) => b.usedPercent - a.usedPercent).map((row) => <LimitBar key={row.label} row={row} />) : <Empty>{sub.usageSupported ? (reading ? 'Reading…' : 'Usage not read yet.') : `${sub.name} does not tell Relay how much is used.`}</Empty>}
            </div>
          </Panel>
        );
      })}
    </>
  );
}

/**
 * One subscription's own page: who is signed in, every allowance with when it starts again, who runs on it, its
 * version, its models and how it is started. Its buttons are in the page bar.
 */
export function SubPage({ sub, now, reading, actions }: { sub: Subscription; now: number; reading: boolean; actions: SubscriptionActions }) {
  const read = Math.max(0, ...sub.limits.map((row) => row.updatedAt));
  const reached = sub.limits.filter((row) => row.status === 'rejected' || row.usedPercent >= 100);
  const account = sub.account ? [sub.account.label, sub.account.email, sub.account.plan ? `${sub.account.plan} plan` : null].filter(Boolean).join(' · ') : '';
  const status = subStatus(sub);
  return (
    <>
      <PageTitle>{sub.name}</PageTitle>
      <ActionBar>
        <Menu items={[{ label: 'Edit how it is started', run: actions.edit }, { label: 'Remove', danger: true, run: () => actions.remove(sub.name) }]} />
        <Button icon="key" onClick={() => actions.signIn(sub.name)}>
          Sign in
        </Button>
        {sub.usageSupported ? (
          <Button variant="primary" icon="refresh" disabled={reading} onClick={() => actions.refresh(sub.kind)}>
            {reading ? 'Reading…' : 'Read usage again'}
          </Button>
        ) : null}
      </ActionBar>
      <About chip={<Chip big tone={status === 'prob' ? 'bad' : status === 'needs' ? 'needs' : status === 'work' ? 'work' : status === 'done' ? 'done' : 'quiet'} spin={status === 'work'}>{status === 'prob' ? 'Used up' : status === 'needs' ? 'Nearly used up' : status === 'work' ? `${sub.working} working` : status === 'done' ? 'Ready' : 'Not read yet'}</Chip>} where={sub.limits.length ? `Read ${ago(read, now)}` : undefined}>
        {account || 'An AI tool Relay runs agents on.'}
      </About>
      {reached.length ? (
        <section className="k-box k-box-bad">
          <p>{reached.map((row) => row.label).join(' and ')} used up. Below is when it starts again.</p>
        </section>
      ) : null}
      <Label>Allowances</Label>
      <div className="sd-limits">{sub.limits.length ? [...sub.limits].sort((a, b) => b.usedPercent - a.usedPercent).map((row) => <LimitBar key={row.label} row={row} />) : <Empty>{sub.usageSupported ? (reading ? 'Reading…' : 'Usage not read yet.') : `${sub.name} does not tell Relay how much is used.`}</Empty>}</div>
      <Label>Agents on it</Label>
      {sub.agents.length ? (
        <div className="k-line">
          {sub.agents.map((agent) => (
            <Chip key={agent}>{agent}</Chip>
          ))}
        </div>
      ) : (
        <Empty>None yet.</Empty>
      )}
      <VersionBlock sub={sub} actions={actions} />
      <Label end={<IconButton icon="refresh" label={`Read the models of ${sub.name} again`} title="Ask it again what models it offers. This costs nothing." disabled={sub.modelsState === 'reading'} onClick={() => actions.readModels(sub.name)} />}>Models</Label>
      {sub.models.length ? (
        <div className="k-line">
          {sub.models.map((model) => (
            <span key={model.id} className="k-chip" title={model.id}>
              {model.label}
            </span>
          ))}
        </div>
      ) : (
        <Empty>{sub.modelsState === 'reading' ? 'Asking it what models it offers…' : sub.modelsState === 'failed' ? 'It could not be asked. It may need signing in.' : 'Not read yet.'}</Empty>
      )}
      <Label>Started with</Label>
      <code className="command">{sub.command}</code>
    </>
  );
}
