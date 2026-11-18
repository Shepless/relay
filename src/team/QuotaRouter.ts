import * as vscode from 'vscode';

import type { UsageLimit } from '../core/AgentStatus';
import type { SubscriptionsTracker } from './SubscriptionsTracker';
import type { ModelDirectory } from './ModelDirectory';
import { blockingLimit, chooseRoute, limitsFor, planEnsembleRoutes, planRoute, PlannedRouteChoice, PlanOptions, Route, RouteChoice, routeOrder, RoutingNeed, Thoroughness, words } from './ModelRouting';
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

  /** Where an agent's turn should run for a need (tier, effort floor, a different family than a generator). */
  plan(def: { agent: string; model?: string; effort?: string; fallbacks?: string[] }, need?: RoutingNeed): PlannedRouteChoice {
    return planRoute(this.routes(def), r => this.routeBlocked(r), need, this.planOptions(def));
  }

  /** Critics for a generator's work: one route, or two of different families when `thorough`. */
  planCriticEnsemble(def: { agent: string; model?: string; effort?: string; fallbacks?: string[] }, generatorRoute: Route | undefined, thoroughness: Thoroughness = 'balanced', minEffort?: string): PlannedRouteChoice[] {
    return planEnsembleRoutes(this.routes(def), r => this.routeBlocked(r), { thoroughness, diverseFrom: generatorRoute, minEffort }, this.planOptions(def));
  }

  private routeBlocked(r: Route): UsageLimit | undefined {
    return r.model ? this.blockedBy(r.runner, r.model) : this.runnerBlocked(r.runner);
  }

  /** Catalogs, efforts and the latest models of the other configured runners. */
  private planOptions(def: { effort?: string }): PlanOptions {
    const runners = new Set(runnerNames());
    const entries = this.directory.entries().filter(e => runners.has(e.runner));
    const latest = entries.filter(e => e.latest);
    return {
      catalogLookup: r => this.directory.catalogOf(r),
      effortsLookup: r => this.directory.effortsOf(r),
      defaultEffort: def.effort,
      extraCandidates: [...latest, ...entries.filter(e => !e.latest)].map(e => ({ runner: e.runner, model: e.value })),
    };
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
