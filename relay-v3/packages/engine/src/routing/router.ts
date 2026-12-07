// The ModelRouter, two lanes over one availability rule. Lane 1: the Lead chat runs on exactly the route the owner
// picked, and says so when that route cannot run rather than swapping it. Lane 2: an autonomous step runs on the first
// usable slot of its own ordered `StepSlotConfig[]`, as `snapshot.workflows` carries it, and holds with a typed reason
// when none is usable. Nothing here substitutes a model the owner did not list.
import {
  effectiveUsagePercent,
  withoutRepeatedSlots,
  type RunnerKind,
  type ServerToEngine,
  type StepSlotConfig,
  type Subscription,
  type Workflow,
  type WorkflowStep,
} from '@relay-v3/contract';
import type { Hold, HoldReason } from '../pipeline/fsm';

/** A model as the host's catalog has it, from `snapshot.workflows`. */
type CatalogEntry = Extract<ServerToEngine, { type: 'snapshot.workflows' }>['catalog'][number];
/** What the router knows about the host: its model catalog, its subscriptions and the spill watermark. */
export interface Availability {
  readonly catalog: readonly CatalogEntry[];
  readonly subscriptions: readonly Subscription[];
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

/**
 * Whether `route` can run: its model must be in the catalog and available, and its runner must have a signed-in
 * subscription with usage left. A signed-out runner is reported as such even when its models were never probed into
 * the catalog. A subscription whose usage is unknown counts as unused.
 */
function standingOf(route: StepSlotConfig, availability: Availability): Standing {
  const entry = availability.catalog.find((model) => model.runner === route.runner && model.model === route.model);
  if (entry && !entry.available) return { usable: false, blocker: 'unavailable' };
  const signedIn = availability.subscriptions.filter((sub) => sub.providerKey === route.runner && sub.auth.signedIn);
  if (signedIn.length === 0) return { usable: false, blocker: 'signed_out' };
  if (!entry) return { usable: false, blocker: 'unconfigured' };
  const usedPercent = Math.min(...signedIn.map((sub) => usedFor(sub, route.model)));
  return usedPercent >= FULL ? { usable: false, blocker: 'over_quota' } : { usable: true, usedPercent };
}

/**
 * How full `sub` is for `model`: its fullest window that limits the model, 0 when none does. Until the router is told
 * the time (M6/06d), a window past its reset still counts as full.
 */
const usedFor = (sub: Subscription, model: string): number => effectiveUsagePercent(sub.quotaWindows, 0, model) ?? 0;

/** The earliest time one of `runners`' signed-in subscriptions resets, or null when none says. */
function earliestReset(runners: readonly RunnerKind[], subscriptions: readonly Subscription[]): number | null {
  const resets = subscriptions
    .filter((sub) => sub.auth.signedIn && runners.includes(sub.providerKey))
    .flatMap((sub) => sub.quotaWindows.flatMap((window) => (window.resetsAt === null ? [] : [window.resetsAt])));
  return resets.length === 0 ? null : Math.min(...resets);
}

const ownerHold = (reason: HoldReason): Hold => ({ kind: 'owner', reason });

// ---- Lane 2: autonomous workflow steps ----

/** One step to route: the workflow it belongs to, the routes it already ran on, and for a review, the builder's. */
export interface StepRequest {
  readonly workflowSlug: string;
  readonly step: WorkflowStep;
  /** Routes this step already ran on in this run (`pipeline_runtime.tried_routes`, so it survives a restart). */
  readonly tried: readonly StepSlotConfig[];
  /** The route the work under review was actually built on, after any fallback; null for every other step. */
  readonly builtOn: StepSlotConfig | null;
}

/** Where a step runs, or why it waits: `usage` while quota resets, `owner` when only the owner can fix it. */
export type StepRoute =
  | { readonly kind: 'dispatch'; readonly route: StepSlotConfig; readonly spilled: boolean }
  | { readonly kind: 'hold'; readonly hold: Hold };

/** A model family, from the words in a model's name, else from the runner's own makers, else the runner itself. */
type Family = string;

const FAMILY_WORDS: readonly (readonly [Family, RegExp])[] = [
  ['anthropic', /claude|opus|sonnet|haiku|fable/i],
  ['google', /gemini/i],
  ['openai', /gpt|codex|\bo[134]\b|\bo[134]-/i],
];
const RUNNER_FAMILY: Readonly<Partial<Record<RunnerKind, Family>>> = { claude: 'anthropic', agy: 'google', codex: 'openai' };

function familyOf(route: StepSlotConfig): Family {
  return FAMILY_WORDS.find(([, words]) => words.test(route.model))?.[0] ?? (Object.hasOwn(RUNNER_FAMILY, route.runner) ? RUNNER_FAMILY[route.runner] : undefined) ?? route.runner;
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

/** Why no slot can run: `usage` when one waits only on quota, else the owner, told what each slot lacks. */
function holdFor(request: StepRequest, blocked: readonly Blocked[], subscriptions: readonly Subscription[]): Hold {
  const overQuota = [...new Set(blocked.filter((b) => b.blocker === 'over_quota').map((b) => b.slot.runner))];
  if (overQuota.length > 0) {
    return { kind: 'usage', reason: { code: 'quota_exhausted', runners: overQuota, earliestResetAt: earliestReset(overQuota, subscriptions) } };
  }
  const { step } = request;
  return ownerHold({
    code: 'no_available_model',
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
 * family, the owner is asked. Usable slots not yet tried come before those already tried; among them the first under
 * the spill watermark wins (a slot passed over for being above it is a sideways spill), and when every one is above
 * it, the first runs anyway.
 */
export function routeStep(request: StepRequest, availability: Availability): StepRoute {
  const { step, builtOn } = request;
  const configured = withoutRepeatedSlots(step.models);
  const builderFamily = step.step_type === 'review' && builtOn ? familyOf(builtOn) : null;
  const slots = builderFamily ? configured.filter((slot) => familyOf(slot) !== builderFamily) : configured;
  if (builderFamily && configured.length > 0 && slots.length === 0) {
    return {
      kind: 'hold',
      hold: ownerHold({ code: 'no_cross_family_reviewer', workflowSlug: request.workflowSlug, stepName: step.step_name, builderFamily, configuredCount: configured.length }),
    };
  }
  const { untried, retried, blocked } = sortSlots(slots, request.tried, availability);
  // Routes already run on are a last resort: the watermark only chooses among them when no untried slot can run.
  const watermark = availability.spillWatermarkPercent ?? DEFAULT_SPILL_WATERMARK;
  const pick = pickUnderWatermark(untried.length > 0 ? untried : retried, watermark);
  if (!pick) return { kind: 'hold', hold: holdFor(request, blocked, availability.subscriptions) };
  return { kind: 'dispatch', route: pick.slot, spilled: pick.spilled };
}

const MODEL_STEPS = new Set<WorkflowStep['step_type']>(['agent', 'review', 'repair']);

/**
 * Pre-dispatch preflight: every enabled model step of `workflow` has a slot that can run now, checked before the slice
 * is dispatched so it never starts work it cannot finish. Returns the first step's hold, or null when all can run.
 * Disabled steps are skipped. A review is checked against the route its build step would take now, so a workflow
 * with no cross-family reviewer holds before any work starts rather than at review.
 */
export function preflight(workflow: Workflow, availability: Availability): Hold | null {
  let builtOn: StepSlotConfig | null = null;
  for (const step of workflow.steps) {
    if (!step.enabled || !MODEL_STEPS.has(step.step_type)) continue;
    const request = { workflowSlug: workflow.slug, step, tried: [], builtOn: step.step_type === 'review' ? builtOn : null };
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
    const resetsAt = standing.blocker === 'over_quota' ? earliestReset([picked.runner], availability.subscriptions) : null;
    return { kind: 'handoff', route: picked, blocker: standing.blocker, resetsAt };
  }
  return { kind: 'run', route: picked, rebuildsCache: sessionRoute !== null && !sameRoute(sessionRoute, picked) };
}
