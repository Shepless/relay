// The ModelRouter, two lanes over one availability rule. Lane 1: the Lead chat runs on exactly the route the owner
// picked, and says so when that route cannot run rather than swapping it. Lane 2: an autonomous step runs on the first
// usable slot of its own ordered `StepSlotConfig[]`, as `snapshot.workflows` carries it, and holds with a typed reason
// when none is usable. Nothing here substitutes a model the owner did not list.
import {
  earliestQuotaReset,
  effectiveUsagePercent,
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

/** The provider `runner` is spoken to as: its subscription's, else the runner id itself (a built-in runner). */
export const providerOf = (runner: RunnerKind, subscriptions: readonly Subscription[]): RunnerKind =>
  subscriptionOf(runner, subscriptions)?.providerKey ?? runner;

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

/** One step to route: the workflow it belongs to, the routes it already ran on, and for a review, the builder's. */
export interface StepRequest {
  readonly workflowSlug: string;
  readonly step: WorkflowStep;
  /** Routes this step already ran on in this run (`pipeline_runtime.tried_routes`, so it survives a restart). */
  readonly tried: readonly StepSlotConfig[];
  /** The route the work under review was actually built on, after any fallback; null for every other step. */
  readonly builtOn: StepSlotConfig | null;
  /** Routes this step failed to run on (`executionFailed` in `tried_routes_json`): never dispatched again in this run. */
  readonly excluded?: readonly StepSlotConfig[];
  /**
   * The audited last resort for a review: once every usable rival-family slot failed to run, a slot of the builder's own
   * family may run it (another model first). Off by default, and always off in `preflight`.
   */
  readonly allowSameFamilyFallback?: boolean;
}

/**
 * Where a step runs, or why it waits: `quota` while quota resets, `no_model` or `no_reviewer` for the owner to fix,
 * `escalation_exhausted` once every route it could run on failed to run. `fallback` marks a review relaxed onto the
 * builder's own family, which the runner audits as `review_fallback`.
 */
export type StepRoute =
  | { readonly kind: 'dispatch'; readonly route: StepSlotConfig; readonly spilled: boolean; readonly fallback?: true }
  | { readonly kind: 'hold'; readonly hold: UnifiedHold };

/** A model family, from the words in a model's name, else from its provider's makers, else the provider's key. */
type Family = string;

const FAMILY_WORDS: readonly (readonly [Family, RegExp])[] = [
  ['anthropic', /claude|opus|sonnet|haiku|fable/i],
  ['google', /gemini/i],
  ['openai', /gpt|codex|\bo[134]\b|\bo[134]-/i],
];
const PROVIDER_FAMILY: Readonly<Partial<Record<RunnerKind, Family>>> = { claude: 'anthropic', agy: 'google', codex: 'openai' };

/**
 * `route`'s family. A custom ACP tool whose model's name says nothing takes its provider's key, so two accounts of the
 * same provider are one family.
 */
function familyOf(route: StepSlotConfig, subscriptions: readonly Subscription[]): Family {
  const provider = providerOf(route.runner, subscriptions);
  return FAMILY_WORDS.find(([, words]) => words.test(route.model))?.[0] ?? (Object.hasOwn(PROVIDER_FAMILY, provider) ? PROVIDER_FAMILY[provider] : undefined) ?? provider;
}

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
 * Routes one step over its own ordered slots. A review never runs on the builder's family; if every slot is that
 * family, the owner is asked. Routes that failed to run (`excluded`) are skipped outright. Usable slots not yet tried
 * come before those already tried; among them the first under the spill watermark wins (a slot passed over for being
 * above it is a sideways spill), and when every one is above it, the first runs anyway. Only when every usable
 * rival-family slot of a review failed to run, and `allowSameFamilyFallback` is set, may a slot of the builder's own
 * family run it; when nothing is left after routes failed to run, the step holds as `escalation_exhausted`.
 */
export function routeStep(request: StepRequest, availability: Availability): StepRoute {
  const { step, builtOn } = request;
  const configured = withoutRepeatedSlots(step.models);
  const { subscriptions } = availability;
  const builderFamily = step.step_type === 'review' && builtOn ? familyOf(builtOn, subscriptions) : null;
  const rivals = builderFamily ? configured.filter((slot) => familyOf(slot, subscriptions) !== builderFamily) : configured;
  if (builderFamily && configured.length > 0 && rivals.length === 0) {
    return {
      kind: 'hold',
      hold: holdOf({ code: 'no_reviewer', workflowSlug: request.workflowSlug, stepName: step.step_name, builderFamily, configuredCount: configured.length }),
    };
  }
  const { untried, retried, blocked } = sortSlots(rivals.filter((slot) => !failedOn(request, slot)), request.tried, availability);
  // Routes already run on are a last resort: the watermark only chooses among them when no untried slot can run.
  const watermark = availability.spillWatermarkPercent ?? DEFAULT_SPILL_WATERMARK;
  const pick = pickUnderWatermark(untried.length > 0 ? untried : retried, watermark);
  if (pick) return { kind: 'dispatch', route: pick.slot, spilled: pick.spilled };
  return lastResort(request, configured, rivals, blocked, availability);
}

/** Whether `slot` is one of the routes the step failed to run on. */
const failedOn = (request: StepRequest, slot: StepSlotConfig): boolean => (request.excluded ?? []).some((route) => sameRoute(route, slot));

/**
 * No rival slot can run: once every usable rival failed to run (one did, and none is left), the audited same-family
 * fallback when allowed; else the hold for what blocks the slots, or `escalation_exhausted` when only failures remain.
 */
function lastResort(request: StepRequest, configured: readonly StepSlotConfig[], rivals: readonly StepSlotConfig[], blocked: readonly Blocked[], availability: Availability): StepRoute {
  const { builtOn, step } = request;
  const excluded = request.excluded ?? [];
  const mayFallBack = builtOn && request.allowSameFamilyFallback && rivals.length < configured.length && rivals.some((slot) => failedOn(request, slot));
  const own = configured.filter((slot) => !rivals.includes(slot) && !failedOn(request, slot));
  const fallback = mayFallBack ? sameFamilyFallback(request, own, builtOn, availability) : null;
  if (fallback?.route) return fallback.route;
  // A same-family slot waiting only on quota is a wait for the reset, not an exhausted step.
  const waiting = [...blocked, ...(fallback?.overQuota ?? [])];
  if (waiting.length > 0 || excluded.length === 0) return { kind: 'hold', hold: holdFor(request, waiting, availability) };
  const lastError = `Every route listed for ${step.step_name} failed to run (${excluded.map((route) => `${route.runner}/${route.model}`).join(', ')})`;
  return { kind: 'hold', hold: holdOf({ code: 'escalation_exhausted', stepName: step.step_name, attempts: excluded.length, lastError }) };
}

/** The builder-family slot a review falls back to, another model than the builder's first; none when no slot can run, with those only quota blocks. */
function sameFamilyFallback(request: StepRequest, own: readonly StepSlotConfig[], builtOn: StepSlotConfig, availability: Availability): { route: StepRoute | null; overQuota: readonly Blocked[] } {
  const ordered = [...own.filter((slot) => slot.model !== builtOn.model), ...own.filter((slot) => slot.model === builtOn.model)];
  const { untried, retried, blocked } = sortSlots(ordered, request.tried, availability);
  const pick = (untried.length > 0 ? untried : retried)[0];
  return { route: pick ? { kind: 'dispatch', route: pick.slot, spilled: false, fallback: true } : null, overQuota: blocked.filter((each) => each.blocker === 'over_quota') };
}

const MODEL_STEPS = new Set<WorkflowStep['step_type']>(['agent', 'review', 'repair']);

/**
 * Pre-dispatch preflight: every enabled model step of `workflow` has a slot that can run now, checked before the slice
 * is dispatched so it never starts work it cannot finish. Returns the first step's hold, or null when all can run.
 * Disabled steps are skipped. A review is checked against the route its build step would take now, so a workflow
 * with no cross-family reviewer holds before any work starts rather than at review.
 */
export function preflight(workflow: Workflow, availability: Availability): UnifiedHold | null {
  let builtOn: StepSlotConfig | null = null;
  for (const step of workflow.steps) {
    if (!step.enabled || !MODEL_STEPS.has(step.step_type)) continue;
    // Strict: no excluded route and never the same-family fallback, so a workflow with no rival reviewer holds up front.
    const request = { workflowSlug: workflow.slug, step, tried: [], builtOn: step.step_type === 'review' ? builtOn : null, excluded: [], allowSameFamilyFallback: false };
    const routed = routeStep(request, availability);
    if (routed.kind === 'hold') return routed.hold;
    if (step.step_type === 'agent') builtOn = routed.route;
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

export function routeLead(request: LeadRequest, availability: Availability): LeadRoute {
  const { picked, sessionRoute } = request;
  const standing = standingOf(picked, availability);
  if (!standing.usable) {
    const resetsAt = standing.blocker === 'over_quota' ? earliestReset([picked], availability) : null;
    return { kind: 'handoff', route: picked, blocker: standing.blocker, resetsAt };
  }
  return { kind: 'run', route: picked, rebuildsCache: sessionRoute !== null && !sameRoute(sessionRoute, picked) };
}
