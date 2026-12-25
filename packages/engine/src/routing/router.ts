// The ModelRouter, two lanes over one availability rule. Lane 1: the Lead chat runs on exactly the route the owner
// picked, and says so when that route cannot run rather than swapping it. Lane 2: an autonomous step runs on the first
// usable slot of its own ordered `StepSlotConfig[]`, as `snapshot.workflows` carries it, and holds with a typed reason
// when none is usable. Nothing here substitutes a model the owner did not list.
import {
  earliestQuotaReset,
  effectiveProviderKey,
  effectiveUsagePercent,
  isModelStepType,
  quotaWindowsFor,
  withoutRepeatedSlots,
  type RunnerKind,
  type ServerToEngine,
  type StepSlotConfig,
  type Subscription,
  type Workflow,
  type WorkflowStep,
} from '@relay-v3/contract';
import { holdOf, type UnifiedHold } from '../pipeline/fsm';

/** A model as the host's catalog has it, from `snapshot.workflows`. */
type CatalogEntry = Extract<ServerToEngine, { type: 'snapshot.workflows' }>['catalog'][number];
/** What the router knows about the host: its model catalog, its subscriptions, the time and the spill watermark. */
export interface Availability {
  readonly catalog: readonly CatalogEntry[];
  /** Each route's runner is one of these, by `id`. */
  readonly subscriptions: readonly Subscription[];
  /** Now, in ms: a quota window past its reset counts as empty. */
  readonly now: number;
  /** The usage percent at which work spills sideways to the next slot; 80 when the owner has not set it. */
  readonly spillWatermarkPercent?: number;
}

const DEFAULT_SPILL_WATERMARK = 80;
const FULL = 100;

type Blocker = 'unconfigured' | 'signed_out' | 'unavailable' | 'over_quota';

/** Whether a route can run now, and how full its least-used signed-in subscription is when it can. */
type Standing = { readonly usable: true; readonly usedPercent: number } | { readonly usable: false; readonly blocker: Blocker };

/** The one rule for when two routes are the same: the contract's own, over runner, model, effort and speed. */
export const sameRoute = (a: StepSlotConfig, b: StepSlotConfig): boolean => withoutRepeatedSlots([a, b]).length === 1;

/** The subscription `runner` names, or undefined when the host has none by that id. */
const subscriptionOf = (runner: RunnerKind, subscriptions: readonly Subscription[]): Subscription | undefined =>
  subscriptions.find((sub) => sub.id === runner);

/** The windows that count for `sub`'s provider (Antigravity's Gemini ones only), none when there is no subscription. */
const countedWindows = (sub: Subscription | undefined): Subscription['quotaWindows'] =>
  sub ? quotaWindowsFor(sub.providerKey, sub.quotaWindows) : [];

/** The provider `runner` is spoken to as: its subscription's (as `runnerLaunch` picks its dialect), else the runner id itself (a built-in runner). */
export const providerOf = (runner: RunnerKind, subscriptions: readonly Subscription[]): RunnerKind => {
  const sub = subscriptionOf(runner, subscriptions);
  return sub ? effectiveProviderKey(sub) : runner;
};

/**
 * Whether `route` can run: its model must be in the catalog and available, and its runner's subscription must be
 * signed in (and not waiting on sign-in) with usage left for the model, a window past its reset counting as empty. A
 * signed-out runner is reported as such even when its models were never probed into the catalog. A subscription
 * whose usage is unknown counts as unused.
 */
function standingOf(route: StepSlotConfig, availability: Availability): Standing {
  const entry = availability.catalog.find((model) => model.runner === route.runner && model.model === route.model);
  if (entry && !entry.available) return { usable: false, blocker: 'unavailable' };
  const sub = subscriptionOf(route.runner, availability.subscriptions);
  if (!sub || !sub.auth.signedIn || sub.status === 'auth_required') return { usable: false, blocker: 'signed_out' };
  if (!entry) return { usable: false, blocker: 'unconfigured' };
  const usedPercent = effectiveUsagePercent(countedWindows(sub), availability.now, route.model) ?? 0;
  return usedPercent >= FULL ? { usable: false, blocker: 'over_quota' } : { usable: true, usedPercent };
}

/**
 * Why a one-off `slot` cannot run now (no subscription by its runner's id, its model unknown to the host, its runner signed out, or over quota), or null when
 * it can: the same standing a workflow's own slot is held to, worded for the owner who picked it.
 */
export function overrideProblem(slot: StepSlotConfig, availability: Availability): string | null {
  if (!subscriptionOf(slot.runner, availability.subscriptions)) return `Unknown subscription "${slot.runner}"`;
  const standing = standingOf(slot, availability);
  return standing.usable ? null : `${slot.runner}/${slot.model} cannot run now (${standing.blocker})`;
}

/** The soonest a full window limiting one of `routes` resets, or null when none says. */
function earliestReset(routes: readonly StepSlotConfig[], { subscriptions, now }: Availability): number | null {
  const resets = routes.flatMap((route) => {
    const windows = countedWindows(subscriptionOf(route.runner, subscriptions));
    const at = earliestQuotaReset(windows, now, route.model);
    return at === null ? [] : [at];
  });
  return resets.length === 0 ? null : Math.min(...resets);
}

// ---- Lane 2: autonomous workflow steps ----

/** One step to route: the workflow it belongs to and the routes it already ran on. */
export interface StepRequest {
  readonly workflowSlug: string;
  readonly step: WorkflowStep;
  /** Routes this step already ran on in this run (`pipeline_runtime.tried_routes`, so it survives a restart). */
  readonly tried: readonly StepSlotConfig[];
  /** Routes this step failed to run on (`executionFailed` in `tried_routes_json`): never dispatched again in this run. */
  readonly excluded?: readonly StepSlotConfig[];
}

/**
 * Where a step runs, or why it waits: `quota` while quota resets, `no_model` for the owner to fix,
 * `escalation_exhausted` once every route it could run on failed to run.
 */
export type StepRoute =
  | { readonly kind: 'dispatch'; readonly route: StepSlotConfig; readonly spilled: boolean }
  | { readonly kind: 'hold'; readonly hold: UnifiedHold };

type Candidate = { readonly slot: StepSlotConfig; readonly usedPercent: number };

/**
 * The first usable candidate under the spill watermark, else the first usable one; `spilled` when a usable candidate
 * above the watermark was passed over. Null when none is usable.
 */
function pickUnderWatermark(usable: readonly Candidate[], watermark: number): { slot: StepSlotConfig; spilled: boolean } | null {
  const roomy = usable.findIndex((candidate) => candidate.usedPercent < watermark);
  const pick = usable[Math.max(roomy, 0)];
  return pick ? { slot: pick.slot, spilled: roomy > 0 } : null;
}

type Blocked = { readonly slot: StepSlotConfig; readonly blocker: Blocker };

/** Why no slot can run: `quota` when one waits only on quota, else `no_model`, telling the owner what each slot lacks. */
function holdFor(request: StepRequest, blocked: readonly Blocked[], availability: Availability): UnifiedHold {
  const overQuota = blocked.filter((b) => b.blocker === 'over_quota').map((b) => b.slot);
  if (overQuota.length > 0) {
    const runners = [...new Set(overQuota.map((slot) => slot.runner))];
    return holdOf({ code: 'quota', runners, earliestResetAt: earliestReset(overQuota, availability) });
  }
  const { step } = request;
  return holdOf({
    code: 'no_model',
    workflowSlug: request.workflowSlug,
    stepName: step.step_name,
    stepType: step.step_type,
    missingSlots: blocked.map(({ slot, blocker }) => ({ runner: slot.runner, model: slot.model, reason: blocker })),
  });
}

/** Splits `slots`, keeping their order, into usable untried ones, usable already-tried ones, and blocked ones. */
function sortSlots(slots: readonly StepSlotConfig[], tried: readonly StepSlotConfig[], availability: Availability) {
  const untried: Candidate[] = [];
  const retried: Candidate[] = [];
  const blocked: Blocked[] = [];
  for (const slot of slots) {
    const standing = standingOf(slot, availability);
    if (!standing.usable) blocked.push({ slot, blocker: standing.blocker });
    else if (tried.some((route) => sameRoute(route, slot))) retried.push({ slot, usedPercent: standing.usedPercent });
    else untried.push({ slot, usedPercent: standing.usedPercent });
  }
  return { untried, retried, blocked };
}

/**
 * Routes one step over its own ordered slots, the owner's order verbatim (a review included: it may run on the builder's
 * own provider or model). Routes that failed to run (`excluded`) are skipped outright. Usable slots not yet tried
 * come before those already tried; among them the first under the spill watermark wins (a slot passed over for being
 * above it is a sideways spill), and when every one is above it, the first runs anyway. When nothing can run, the step
 * holds for what blocks its slots, or as `escalation_exhausted` once only routes that failed to run remain.
 */
export function routeStep(request: StepRequest, availability: Availability): StepRoute {
  const { step } = request;
  const excluded = request.excluded ?? [];
  const slots = withoutRepeatedSlots(step.models).filter((slot) => !excluded.some((route) => sameRoute(route, slot)));
  const { untried, retried, blocked } = sortSlots(slots, request.tried, availability);
  // Routes already run on are a last resort: the watermark only chooses among them when no untried slot can run.
  const watermark = availability.spillWatermarkPercent ?? DEFAULT_SPILL_WATERMARK;
  const pick = pickUnderWatermark(untried.length > 0 ? untried : retried, watermark);
  if (pick) return { kind: 'dispatch', route: pick.slot, spilled: pick.spilled };
  if (blocked.length > 0 || excluded.length === 0) return { kind: 'hold', hold: holdFor(request, blocked, availability) };
  const lastError = `Every route listed for ${step.step_name} failed to run (${excluded.map((route) => `${route.runner}/${route.model}`).join(', ')})`;
  return { kind: 'hold', hold: holdOf({ code: 'escalation_exhausted', stepName: step.step_name, attempts: excluded.length, lastError }) };
}

/**
 * Pre-dispatch preflight: every enabled model step of `workflow` has a slot that can run now, checked before the slice
 * is dispatched so it never starts work it cannot finish. Returns the first step's hold, or null when all can run.
 * Disabled steps are skipped.
 */
export function preflight(workflow: Workflow, availability: Availability): UnifiedHold | null {
  for (const step of workflow.steps) {
    if (!step.enabled || !isModelStepType(step.step_type)) continue;
    const routed = routeStep({ workflowSlug: workflow.slug, step, tried: [] }, availability);
    if (routed.kind === 'hold') return routed.hold;
  }
  return null;
}

// ---- Lane 1: the interactive Lead chat ----

/** The route the owner picked for the Lead chat, and the one its open session last ran on (null: no session yet). */
export interface LeadRequest {
  readonly picked: StepSlotConfig;
  readonly sessionRoute: StepSlotConfig | null;
}

/**
 * The Lead chat runs on `picked` and nothing else. `rebuildsCache` warns that the next turn re-reads the conversation
 * at full price, because the picked route (its effort included) differs from the session's. A route that cannot run
 * is handed back to the owner with why and, for quota, when it resets: it is never silently swapped.
 */
export type LeadRoute =
  | { readonly kind: 'run'; readonly route: StepSlotConfig; readonly rebuildsCache: boolean }
  | { readonly kind: 'handoff'; readonly route: StepSlotConfig; readonly blocker: Blocker; readonly resetsAt: number | null };

/** What the host last pushed that names a default Lead route: `snapshot.config` and `snapshot.workflows`. */
interface DefaultSources {
  readonly config: { readonly settings: { readonly leadDefault?: StepSlotConfig | null | undefined } } | null;
  readonly workflows: { readonly catalog: readonly CatalogEntry[] } | null;
}

/**
 * The route a chat with no model yet runs on: the owner's default Lead route, else the host's first available model,
 * else none (the chat then asks the owner to pick one).
 */
export function defaultLeadRoute({ config, workflows }: DefaultSources): StepSlotConfig | null {
  const picked = config?.settings.leadDefault;
  if (picked) return picked;
  const first = workflows?.catalog.find((entry) => entry.available);
  return first ? { runner: first.runner, model: first.model } : null;
}

// ---- Architecture reviews ----

/** What an Architecture review's route is read from: the owner's picks, the model catalog and the signed-in subscriptions. */
interface ArchitectureSources {
  readonly config: {
    readonly settings: {
      readonly leadDefault?: StepSlotConfig | null | undefined;
      readonly architectureModel?: StepSlotConfig | null | undefined;
      readonly architectureDeepModel?: StepSlotConfig | null | undefined;
      readonly architectureReaderModel?: StepSlotConfig | null | undefined;
    };
  } | null;
  readonly workflows: DefaultSources['workflows'];
  readonly quota: { readonly subscriptions: readonly Subscription[] } | null;
}

/**
 * Whether a saved Architecture pick still stands: one whose model is gone or whose subscription is signed out does not;
 * one that is only over quota does, never silently swapped. Until the host has pushed its catalog and subscriptions,
 * nothing can be told about a pick, so it is taken as is.
 */
function savedPickStands(route: StepSlotConfig, { workflows, quota }: ArchitectureSources): boolean {
  if (!workflows || !quota) return true;
  const standing = standingOf(route, { catalog: workflows.catalog, subscriptions: quota.subscriptions, now: 0 });
  return standing.usable || standing.blocker === 'over_quota';
}

/**
 * The route a review of `depth` runs on: a `deep` one on the Deep model, else the Architecture model; a `fast` one on
 * the Architecture model; either way the default Lead route when none of those is set or still stands.
 */
export function architectureRoute(sources: ArchitectureSources, depth: 'fast' | 'deep'): StepSlotConfig | null {
  const { config } = sources;
  const picks = [depth === 'deep' ? config?.settings.architectureDeepModel : null, config?.settings.architectureModel];
  return picks.find((route): route is StepSlotConfig => route != null && savedPickStands(route, sources)) ?? defaultLeadRoute(sources);
}

/** The models one Deep audit is pinned to, or why it cannot start. */
export type DeepRoutes =
  | { readonly kind: 'pinned'; readonly architect: Readonly<StepSlotConfig>; readonly reader: Readonly<StepSlotConfig> }
  | { readonly kind: 'unavailable'; readonly reason: string };

/** What a Deep audit's pair is read from; `now` tells whether a named override is over quota. */
type DeepSources = ArchitectureSources & { readonly now: number };

/** One-run picks for a Deep audit; an omitted one inherits. */
interface DeepOverrides {
  readonly architectModel?: StepSlotConfig | undefined;
  readonly readerModel?: StepSlotConfig | undefined;
}

/** Why a named Deep override cannot run now, or null; nothing can be told until the host has pushed its catalog and subscriptions. */
function deepOverridesProblem({ workflows, quota, now }: DeepSources, { architectModel, readerModel }: DeepOverrides): string | null {
  if (!workflows || !quota) return null;
  const availability = { catalog: workflows.catalog, subscriptions: quota.subscriptions, now };
  for (const [role, slot] of [['Deep Architect', architectModel], ['Deep Code Reader', readerModel]] as const) {
    const problem = slot && overrideProblem(slot, availability);
    if (problem) return `${role}: ${problem}`;
  }
  return null;
}

/**
 * The Deep Architect and Code Reader pair for one audit, copied and frozen so a setting edited mid-run cannot change it.
 * The Architect is its override, else the `deep` review route; the Reader is its override, else its own saved pick,
 * else the resolved Architect, always a whole slot. A named override that cannot run now (over quota included) fails
 * the audit with why, rather than run on another model.
 */
export function architectureDeepRoutes(sources: DeepSources, overrides: DeepOverrides = {}): DeepRoutes {
  const reason = deepOverridesProblem(sources, overrides);
  if (reason) return { kind: 'unavailable', reason };
  const architect = overrides.architectModel ?? architectureRoute(sources, 'deep');
  if (!architect) return { kind: 'unavailable', reason: 'No signed-in AI model is available for a Deep audit.' };
  const saved = sources.config?.settings.architectureReaderModel;
  const reader = overrides.readerModel ?? (saved && savedPickStands(saved, sources) ? saved : architect);
  return Object.freeze({ kind: 'pinned', architect: Object.freeze({ ...architect }), reader: Object.freeze({ ...reader }) });
}

export function routeLead(request: LeadRequest, availability: Availability): LeadRoute {
  const { picked, sessionRoute } = request;
  const standing = standingOf(picked, availability);
  if (!standing.usable) {
    const resetsAt = standing.blocker === 'over_quota' ? earliestReset([picked], availability) : null;
    return { kind: 'handoff', route: picked, blocker: standing.blocker, resetsAt };
  }
  return { kind: 'run', route: picked, rebuildsCache: sessionRoute !== null && !sameRoute(sessionRoute, picked) };
}
