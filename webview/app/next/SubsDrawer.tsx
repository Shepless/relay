import { limitStanding, limitTone } from '../../../src/shared/limits';
import { Button } from '../Button';
import { ActionBar, PageTitle } from '../inside';
import { About, BarActions, Chip, Disclosure, Empty, KeyValue, Label, ListHead, Spinner } from '../kit';
import { useState } from 'react';
import type { Subscription } from '../../../src/shared/contracts/subscriptions';
import { LimitBar, VersionBlock, tightest, type SubscriptionActions } from '../cockpit/Subscriptions';
import { ago, useClock } from '../ui';
import type { Status } from './status';
import { TIER_LABEL } from '../team/TeamTab';

/** The tiers that use a tool, as one sentence: "In the Fast and Deep tiers". */
export function tiersSaid(tiers: NonNullable<Subscription['tiers']>): string {
  const names = tiers.map((tier) => TIER_LABEL[tier]);
  const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  return `In the ${listed} tier${names.length > 1 ? 's' : ''}`;
}

/** Where one subscription stands: a limit reached is a problem, one nearly reached needs you, agents at work are working. */
export function subStatus(sub: Subscription, now: number = Date.now()): Status {
  // (how each limit stands is decided in one place, for bars and marks alike: src/shared/limits.ts)
  const stands = sub.limits.map((row) => limitStanding(row, now));
  if (stands.includes('reached')) {
    return 'prob';
  }
  if (stands.includes('near')) {
    return 'needs';
  }
  return sub.working ? 'work' : sub.limits.length ? 'done' : 'idle';
}

const MARK: Record<Status, 'bad' | 'needs' | 'work' | 'done' | 'next'> = { prob: 'bad', needs: 'needs', work: 'work', done: 'done', idle: 'next', skip: 'next' };
const byFullest = (subs: Subscription[]) => [...subs].sort((a, b) => (tightest(b.limits)?.usedPercent ?? -1) - (tightest(a.limits)?.usedPercent ?? -1));

/**
 * Subscriptions, as the list of its section: one line for each AI tool Relay runs agents on, the closest to its
 * limit first, with its fullest limit. Every allowance is on its own page, in the middle.
 */
export function SubsList({ subs, selected, onPick, onAdd, reading }: { subs: Subscription[] | undefined; selected: string | undefined; onPick(name: string): void; onAdd(): void; reading: boolean }) {
  // (a limit starts again with time: read against the shared clock, so the list is right without the window drawing again)
  const now = useClock();
  return (
    <>
      <ListHead title="Subscriptions" action={<Button icon="add" onClick={onAdd}>Add</Button>} />
      {!subs ? <Empty>Loading…</Empty> : null}
      {subs && !subs.length ? <Empty>A subscription is an AI tool, such as Claude Code, that Relay runs agents on. Add one to start.</Empty> : null}
      {/* (one line each: a dot for how close it is to running out, its name, and its fullest limit; the owner, 2026-11-29) */}
      {byFullest(subs ?? []).map((sub) => {
        const top = tightest(sub.limits);
        const tone = top ? limitTone(top, now) : undefined;
        const status = subStatus(sub, now);
        const says = [sub.working ? `${sub.working} working` : '', top ? `${top.label} · ${Math.round(top.usedPercent)}%` : sub.usageSupported ? (reading ? 'reading…' : 'not read yet') : 'not reported'].filter(Boolean).join(' · ');
        return (
          <button type="button" key={sub.name} className="rl-item rl-item-one rl-item-subs" aria-current={selected === sub.name ? 'true' : undefined} onClick={() => onPick(sub.name)}>
            {status === 'work' ? <Spinner /> : <span className={`k-mark k-mark-${tone === 'bad' ? 'bad' : tone === 'needs' ? 'needs' : MARK[status]}`} aria-hidden="true" />}
            <b>{sub.name}</b>
            <span className={`rl-ago${tone ? ` rl-tone-${tone}` : ''}`} title={says}>
              {says}
            </span>
          </button>
        );
      })}
    </>
  );
}

/**
 * One subscription's own page, in calm full-bleed sections split by hairlines: who is signed in, every allowance as a
 * usage bar with when it starts again, and the tiers that use it. How it is started, its version and its models sit
 * behind a closed **More details**. Its buttons are in the page bar.
 */
export function SubPage({ sub, now: given, reading, actions, detailsOpen = false }: { sub: Subscription; /** The time now; left out, the shared clock's (`useClock`). */ now?: number; reading: boolean; actions: SubscriptionActions; /** More details starts open (it starts closed, unless a version is being tried). */ detailsOpen?: boolean }) {
  const now = useClock(given);
  const read = Math.max(0, ...sub.limits.map((row) => row.updatedAt));
  const reached = sub.limits.filter((row) => limitStanding(row, now) === 'reached');
  const account = sub.account ? [sub.account.label, sub.account.email, sub.account.plan ? `${sub.account.plan} plan` : null].filter(Boolean).join(' · ') : '';
  const status = subStatus(sub, now);
  // (its chip in the colour of its fullest bar: amber from 75%, red from 90%)
  const fullest = tightest(sub.limits);
  // (it answers for itself: an account, usage read, or its models: it needs no signing in)
  const signedIn = !!sub.account || sub.limits.length > 0 || sub.models.length > 0;
  const [allModels, setAllModels] = useState(false);
  // (its version said in a line; one with something to know or do says it in its own block, with its button)
  const versionBlock = !(sub.version.kind === 'own' && !sub.version.trying && !sub.version.note);
  return (
    <>
      <PageTitle>{sub.name}</PageTitle>
      <ActionBar>
        <BarActions
          actions={[
            // (signed in, Sign in is rare; reading usage again asks for its models too: one way to read it again)
            { label: 'Sign in', icon: 'key', primary: !signedIn, rare: signedIn, run: () => actions.signIn(sub.name) },
            sub.usageSupported && { label: reading ? 'Reading…' : 'Read usage again', icon: 'refresh', disabled: reading, run: () => (actions.refresh(sub.kind), actions.readModels(sub.name)) },
            { label: 'Edit how it is started', rare: true, title: `It is started with: ${sub.command}`, run: actions.edit },
            { label: 'Remove', danger: true, run: () => actions.remove(sub.name) },
          ]}
        />
      </ActionBar>
      <About chip={<Chip big tone={status === 'prob' ? 'bad' : status === 'needs' ? (fullest && limitTone(fullest, now) === 'bad' ? 'bad' : 'needs') : status === 'work' ? 'work' : status === 'done' ? 'done' : 'quiet'} spin={status === 'work'}>{status === 'prob' ? 'Used up' : status === 'needs' ? 'Nearly used up' : status === 'work' ? `${sub.working} working` : status === 'done' ? 'Ready' : 'Not read yet'}</Chip>} where={sub.limits.length ? `Read ${ago(read, now)}` : undefined}>
        {account || undefined}
      </About>
      {reached.length ? (
        <section className="k-box k-box-bad">
          <p>{reached.map((row) => row.label).join(' and ')} used up. Below is when it starts again.</p>
        </section>
      ) : null}
      <section className="sd-sec">
        <Label>Allowances</Label>
        {/* (three columns on a desktop, its name, its bar and how full; stacked on a phone) */}
        <div className="sd-usage">{sub.limits.length ? [...sub.limits].sort((a, b) => b.usedPercent - a.usedPercent).map((row) => <LimitBar key={row.label} row={row} />) : <Empty>{sub.usageSupported ? (reading ? 'Reading…' : 'Usage not read yet.') : `${sub.name} does not tell Relay how much is used.`}</Empty>}</div>
      </section>
      <section className="sd-sec">
        <Label>Runs on it</Label>
        {/* (the tiers alone decide where agents run: a tool is used by the tiers whose models it gives) */}
        {sub.tiers?.length ? <p>{tiersSaid(sub.tiers)}</p> : <Empty>No tier uses it. Model tiers, in Global Settings, decide what each tier runs on.</Empty>}
      </section>
      <section className="sd-sec sd-details">
        {/* (an update, a note or a version being tried is something to see: its details open by themselves; keyed so
            another tool, or a trial starting, opens or closes them again) */}
        <Disclosure key={`${sub.name}:${versionBlock}`} label="More details" defaultOpen={detailsOpen || versionBlock}>
          <KeyValue
            rows={[
              ['Started with', <code key="command">{sub.command}</code>],
              ...(versionBlock ? [] : [['Version', sub.version.current ?? 'Looks after itself'] as [string, string]]),
              [
                'Models',
                sub.models.length ? (
                  <div className="k-line" key="models">
                    {(allModels ? sub.models : sub.models.slice(0, 4)).map((model) => (
                      <span key={model.id} className="k-chip" title={model.id}>
                        {model.label}
                      </span>
                    ))}
                    {sub.models.length > 4 ? (
                      <Button size="sm" variant="quiet" onClick={() => setAllModels(!allModels)}>
                        {allModels ? 'Show fewer' : `Show all ${sub.models.length}`}
                      </Button>
                    ) : null}
                    {/* (read when a place that shows them is opened, not on a timer: said when) */}
                    {sub.modelsReadAt ? <span className="k-hint">read {ago(sub.modelsReadAt, now)}</span> : null}
                  </div>
                ) : sub.modelsState === 'reading' ? (
                  'Asking it what models it offers…'
                ) : sub.modelsState === 'failed' ? (
                  'It could not be asked. It may need signing in.'
                ) : (
                  'Not read yet.'
                ),
              ],
            ]}
          />
          {versionBlock ? <VersionBlock sub={sub} actions={actions} /> : null}
        </Disclosure>
      </section>
    </>
  );
}
