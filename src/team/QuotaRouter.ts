import * as vscode from 'vscode';

import type { UsageLimit } from '../core/AgentStatus';
import type { SubscriptionsTracker } from './SubscriptionsTracker';
import type { ModelDirectory } from './ModelDirectory';
import { blockingLimit, chooseModel, limitsFor, ModelChoice, modelOrder, words } from './ModelRouting';

/**
 * Quota-aware model choice for any runner, from the usage limits the Subscriptions
 * tab shows: a model whose limit is used up (`relay.fallbacks.switchAtPercent`) is
 * passed over for the agent's next fallback.
 */
export class QuotaRouter {
  constructor(private readonly subscriptions: SubscriptionsTracker, private readonly directory: ModelDirectory) {}

  /** The limit that rules out `model` on `runner` right now, if any. */
  blockedBy(runner: string, model: string): UsageLimit | undefined {
    const limits = this.subscriptions.snapshot().find(s => s.name === runner)?.limits ?? [];
    if (!limits.length) { return undefined; }
    const atPercent = vscode.workspace.getConfiguration('relay').get<number>('fallbacks.switchAtPercent', 100);
    const catalog = this.directory.catalogOf(runner);
    const text = (e: { id: string; name: string; family: string; provider: string }) => `${e.id} ${e.name} ${e.family} ${e.provider}`;
    const runnerWords = new Set(catalog.flatMap(e => words(text(e))));
    const entry = catalog.find(e => e.id.toLowerCase() === model.toLowerCase());
    const modelWords = new Set(words(entry ? text(entry) : model));
    return blockingLimit(limitsFor(limits, runnerWords, modelWords), atPercent);
  }

  /** The model an agent's turn should run on, and the ones passed over. */
  choose(def: { agent: string; model?: string; fallbacks?: string[] }): ModelChoice {
    return chooseModel(modelOrder(def), m => this.blockedBy(def.agent, m));
  }
}
