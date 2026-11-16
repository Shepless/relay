import * as vscode from 'vscode';

import type { UsageLimit } from '../core/AgentStatus';
import type { SubscriptionsTracker } from './SubscriptionsTracker';
import type { ModelDirectory } from './ModelDirectory';
import { blockingLimit, chooseRoute, limitsFor, Route, RouteChoice, routeOrder, words } from './ModelRouting';
import { getAgentConfigs } from '../config/AgentConfig';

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

  /** The agent's routes in order: its own runner and model, then its fallbacks (any runner). */
  routes(def: { agent: string; model?: string; fallbacks?: string[] }): Route[] {
    return routeOrder(def, runnerNames());
  }

  /** Where an agent's turn should run (the first route not used up), and the routes passed over. */
  choose(def: { agent: string; model?: string; fallbacks?: string[] }): RouteChoice {
    return chooseRoute(this.routes(def), r => (r.model ? this.blockedBy(r.runner, r.model) : this.runnerBlocked(r.runner)));
  }

  /** A runner's default model is ruled out only by a limit on the whole runner (one naming no model). */
  private runnerBlocked(runner: string): UsageLimit | undefined {
    return this.blockedBy(runner, '');
  }
}

/** The configured runners (`relay.agents` entries, not agent files). */
export function runnerNames(): string[] {
  return Object.entries(getAgentConfigs()).filter(([, c]) => !c.definition).map(([n]) => n);
}
