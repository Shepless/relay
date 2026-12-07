import type { RpcOutput, StepSlotConfig } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { pushQuota, pushWorkflows, type ActiveEngines, type Catalog } from './engines';

type Subscription = RpcOutput<'global.subscriptions.list'>['subscriptions'][number];

/** What a runner's provider tells about one subscription: its usage now, and the models it may run. */
export interface QuotaSource {
  usage(subscription: Subscription): Promise<{ signedIn: boolean; usage: Subscription['usage'] }>;
  models(subscription: Subscription): Promise<string[]>;
}

/** The subscription `id`; throws when there is none. */
export function subscriptionOf(store: GlobalStore, id: string): Subscription {
  const subscription = store.usageLimits.list().find((candidate) => candidate.id === id);
  if (!subscription) throw new Error(`No subscription ${id}`);
  return subscription;
}

/**
 * The host's one quota poller: each subscription's provider is asked once per poll however many engines run (a poll
 * already under way is joined, not repeated), and active engines get the result as `snapshot.quota`. Each poll also
 * asks every subscription's models, so the host catalog is rebuilt after a restart with no owner action; the models a
 * runner first reports fill the built-in workflows' empty model slots.
 */
export class QuotaPoller {
  private polling: Promise<void> | null = null;
  private readonly known = new Map<string, Catalog[number]>();

  constructor(
    private readonly store: GlobalStore,
    private readonly source: QuotaSource,
    private readonly engines: ActiveEngines,
  ) {}

  /** Polls every subscription once; throws (after recording the rest) when a provider could not be read. */
  poll(): Promise<void> {
    this.polling ??= this.pollOnce().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  /** The subscription's models now, asked of its provider at once. */
  async probe(subscriptionId: string): Promise<string[]> {
    const subscription = subscriptionOf(this.store, subscriptionId);
    const models = await this.source.models(subscription);
    this.found(subscription.runner, models);
    pushWorkflows(this.store, this.engines, this.catalog());
    return models;
  }

  /** Every model a probe has found, and whether the latest probe of its runner still lists it. */
  catalog(): Catalog {
    return [...this.known.values()];
  }

  private async pollOnce(): Promise<void> {
    const subscriptions = this.store.usageLimits.list();
    const before = JSON.stringify(this.catalog());
    const [usages, models] = await Promise.all([
      Promise.allSettled(subscriptions.map((subscription) => this.source.usage(subscription))),
      Promise.allSettled(subscriptions.map((subscription) => this.source.models(subscription))),
    ]);
    const failures: unknown[] = [];
    subscriptions.forEach((subscription, index) => {
      const usage = usages[index] as PromiseSettledResult<Awaited<ReturnType<QuotaSource['usage']>>>;
      const found = models[index] as PromiseSettledResult<string[]>;
      if (usage.status === 'rejected') failures.push(usage.reason);
      else this.store.usageLimits.recordUsage(subscription.id, usage.value.signedIn, usage.value.usage);
      if (found.status === 'rejected') failures.push(found.reason);
      else this.found(subscription.runner, found.value);
    });
    pushQuota(this.store, this.engines);
    if (JSON.stringify(this.catalog()) !== before) pushWorkflows(this.store, this.engines, this.catalog());
    if (failures.length > 0) throw new AggregateError(failures, `${failures.length} subscription read(s) failed`);
  }

  /** Records what `runner` runs now; the first model it reports seeds every empty built-in step. */
  private found(runner: Subscription['runner'], models: readonly string[]): void {
    for (const entry of this.known.values()) if (entry.runner === runner) this.known.set(`${runner}/${entry.model}`, { ...entry, available: false });
    for (const model of models) this.known.set(`${runner}/${model}`, { runner, model, available: true });
    if (models[0] !== undefined) seedEmptySlots(this.store, { runner, model: models[0] });
  }
}

/**
 * Gives every model step of a built-in host workflow that lists no model yet `slot`, so a fresh host can work as
 * soon as one provider is signed in. A step the owner has filled is never touched, so this is safe on every probe.
 */
function seedEmptySlots(store: GlobalStore, slot: StepSlotConfig): void {
  for (const { workflow } of store.workflows.list()) {
    // model steps are the ones without an adapter
    const empty = (step: (typeof workflow.steps)[number]): boolean => step.adapter === null && step.models.length === 0;
    if (!workflow.builtIn || !workflow.steps.some(empty)) continue;
    store.workflows.save({ ...workflow, steps: workflow.steps.map((step) => (empty(step) ? { ...step, models: [slot] } : step)) });
  }
}
