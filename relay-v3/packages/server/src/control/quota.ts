import type { RunnerKind, StepSlotConfig, Subscription } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { pushQuota, pushWorkflows, type ActiveEngines, type Catalog } from './engines';

/** One usage reading of a subscription: how full its one window is and when it resets; null when none could be read. */
type Usage = { readonly usedPercent: number; readonly resetsAt: number | null } | null;

/** How long a runner's probed models are served to `probe()` before its tool is asked again. */
const MODELS_FRESH_MS = 5 * 60_000;

/** What a runner's provider tells about one subscription: its usage now, and the models it may run. */
export interface QuotaSource {
  usage(subscription: Subscription): Promise<{ signedIn: boolean; usage: Usage }>;
  models(subscription: Subscription): Promise<string[]>;
}

/** The subscription `id`; throws when there is none. */
export function subscriptionOf(store: GlobalStore, id: string): Subscription {
  const subscription = store.subscriptions.get(id);
  if (!subscription) throw new Error(`No subscription ${id}`);
  return subscription;
}

/**
 * The host's one quota poller: each subscription's provider is asked once per poll however many engines run (a poll
 * already under way is joined, not repeated), and active engines get the result as `snapshot.quota`. Each poll also
 * asks every subscription's models, so the host catalog is rebuilt after a restart with no owner action; the models a
 * runner first reports fill the built-in workflows' empty model slots. A runner's tool is asked once however many of
 * its subscriptions there are, and a probe already under way for it is joined, not repeated.
 */
export class QuotaPoller {
  private polling: Promise<void> | null = null;
  private readonly known = new Map<string, Catalog[number]>();
  private readonly probing = new Map<RunnerKind, Promise<string[]>>();
  private readonly probed = new Map<RunnerKind, { models: string[]; at: number }>();

  constructor(
    private readonly store: GlobalStore,
    private readonly source: QuotaSource,
    private readonly engines: ActiveEngines,
    private readonly now: () => number = Date.now,
  ) {}

  /** Polls every subscription once; throws (after recording the rest) when a provider could not be read. */
  poll(): Promise<void> {
    this.polling ??= this.pollOnce().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  /**
   * The models of `subscriptions`' runners, each runner asked once: a recent non-empty probe's, else asked of its
   * provider at once. Active engines get the updated workflows once, however many runners were asked.
   */
  async probe(subscriptions: readonly Subscription[]): Promise<string[]> {
    const perRunner = [...new Map(subscriptions.map((subscription) => [subscription.providerKey, subscription])).values()];
    let asked = false;
    const models = await Promise.all(
      perRunner.map((subscription) => {
        const recent = this.probed.get(subscription.providerKey);
        if (recent && recent.models.length > 0 && this.now() - recent.at < MODELS_FRESH_MS) return recent.models;
        asked = true;
        return this.modelsOf(subscription);
      }),
    );
    if (asked) pushWorkflows(this.store, this.engines, this.catalog());
    return [...new Set(models.flat())];
  }

  /** Every model a probe has found, and whether the latest probe of its runner still lists it. */
  catalog(): Catalog {
    return [...this.known.values()];
  }

  private async pollOnce(): Promise<void> {
    const subscriptions = this.store.subscriptions.list();
    const before = JSON.stringify(this.catalog());
    // one subscription stands for its runner: the models are the tool's, not the subscription's
    const perRunner = [...new Map(subscriptions.map((subscription) => [subscription.providerKey, subscription])).values()];
    const [usages, models] = await Promise.all([
      Promise.allSettled(subscriptions.map((subscription) => this.source.usage(subscription))),
      Promise.allSettled(perRunner.map((subscription) => this.modelsOf(subscription))),
    ]);
    const failures: unknown[] = [];
    subscriptions.forEach((subscription, index) => {
      const usage = usages[index] as PromiseSettledResult<Awaited<ReturnType<QuotaSource['usage']>>>;
      if (usage.status === 'rejected') failures.push(usage.reason);
      else this.record(subscription.id, usage.value.signedIn, usage.value.usage);
    });
    for (const found of models) if (found.status === 'rejected') failures.push(found.reason);
    pushQuota(this.store, this.engines);
    if (JSON.stringify(this.catalog()) !== before) pushWorkflows(this.store, this.engines, this.catalog());
    if (failures.length > 0) throw new AggregateError(failures, `${failures.length} subscription read(s) failed`);
  }

  /** Stores `usage` as the subscription's one window (none when it could not be read). */
  private record(id: string, signedIn: boolean, usage: Usage): void {
    const windows = usage === null ? [] : [{ id: 'usage', label: 'Usage', scope: null, status: null, ...usage }];
    this.store.subscriptions.replaceQuotaWindows(id, windows, this.now(), signedIn);
  }

  /** Asks `subscription`'s provider its runner's models, joining a probe of that runner already under way. */
  private modelsOf(subscription: Subscription): Promise<string[]> {
    const runner = subscription.providerKey;
    let pending = this.probing.get(runner);
    if (!pending) {
      pending = this.source
        .models(subscription)
        .then((models) => {
          this.probed.set(runner, { models, at: this.now() });
          this.found(runner, models);
          return models;
        })
        .finally(() => this.probing.delete(runner));
      this.probing.set(runner, pending);
    }
    return pending;
  }

  /** Records what `runner` runs now; the first model it reports seeds every empty built-in step. */
  private found(runner: RunnerKind, models: readonly string[]): void {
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
