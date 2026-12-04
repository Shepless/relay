import type { UsageLimit } from '../shared/contracts/usage';
import { blockingLimit, limitModels, limitsFor, modelProviderOf, planRoute, routeKey, routeOrder, words, type Route } from './ModelRouting';

/**
 * Which AI tool and model a new chat for an agent starts on (design, section 5.2): the agent's own,
 * unless a usage limit that applies to it is at the switch point, then the first of its fallbacks
 * that is not. A reviewer is put on a different model family from whoever built the work when one
 * of its options allows. Pure: everything it needs is passed in.
 */
export interface RouteQuestion {
  agent: { name: string; agent: string; model?: string; effort?: string; fallbacks: string[] };
  /** The AI tools that are set up. */
  runners: string[];
  /** The usage limits last heard for an AI tool. */
  limitsOf(runner: string): UsageLimit[];
  /** Switch away from an option when a limit that applies to it is at this percentage. */
  switchAtPercent: number;
  /** Who built the work this agent is about to review. */
  differFrom?: Route;
  /** A second opinion: also differ from what the first reviewer runs on. */
  avoid?: Route;
  /** Every model named anywhere in the team, by AI tool: tells a limit for one model from a limit for all. */
  modelsOf(runner: string): string[];
  now?: number;
}

export interface RoutePick {
  /** The AI tool, as it is named in `relay.agents`. */
  runner: string;
  model?: string;
  effort?: string;
  /** One sentence for the chat, in plain words. */
  why: string;
  /** A few words for the agent's card. */
  tag: string;
}

/** Words that name a model family in a limit's label, whether or not the team uses that model. */
const MODEL_WORDS = ['opus', 'sonnet', 'haiku', 'fable', 'mythos', 'gemini', 'flash', 'pro', 'argon', 'neon', 'carbon', 'hydrogen', 'gpt', 'codex', 'mini'];
const label = (route: Route) => `${route.runner} · ${route.model ?? "the tool's own choice"}`;

/** The pick, or nothing when the agent simply starts on its own AI tool and model. */
export function pickRoute(question: RouteQuestion): RoutePick | undefined {
  const { agent } = question;
  const set = routeOrder(agent, question.runners).filter((route) => question.runners.includes(route.runner));
  if (!set.length) {
    return undefined;
  }
  // A second opinion prefers a different model family from the first reviewer when at least one has quota; never force an exhausted tool over a healthy same-family route
  const others = question.avoid ? set.filter((route) => modelProviderOf(route) !== modelProviderOf(question.avoid as Route)) : set;
  const routes = others.some((route) => !blockerOf(question, route)) ? others : set;
  const choice = planRoute(routes, (route) => blockerOf(question, route), question.differFrom ? { diverseFrom: question.differFrom } : {}, { defaultEffort: agent.effort });
  const own = routeKey(choice.route) === routeKey(set[0]);
  const skipped = choice.skipped.filter((entry, index, all) => all.findIndex((other) => routeKey(other.route) === routeKey(entry.route)) === index);
  const said = limitsSaid(question, skipped);
  // Effort names belong to an AI tool: on another tool the agent runs on that tool's own choice
  const pick = { runner: choice.route.runner, model: choice.route.model, effort: choice.route.runner === agent.agent ? agent.effort : undefined };
  if (skipped.some((entry) => routeKey(entry.route) === routeKey(choice.route))) {
    return { ...pick, why: `Every option for ${agent.name} is at its usage limit: ${said.join('; ')}. Trying ${label(choice.route)} anyway.`, tag: 'every option is at its usage limit' };
  }
  if (question.avoid && !own && !skipped.length && modelProviderOf(choice.route) !== modelProviderOf(question.avoid)) {
    return { ...pick, why: `${agent.name} runs on ${label(choice.route)} here: a second opinion from a different model family than the first reviewer.`, tag: 'a second opinion from another model family' };
  }
  if (choice.reason && question.differFrom) {
    return own && !skipped.length
      ? undefined
      : { ...pick, why: `${agent.name} runs on ${label(choice.route)} here: a different model family from the builder (${question.differFrom.model ?? question.differFrom.runner}), so it does not share its blind spots.`, tag: 'a different model family from the builder' };
  }
  if (own) {
    return undefined;
  }
  return skipped.length ? { ...pick, why: `${agent.name} runs on ${label(choice.route)}: ${said.join('; ')}.`, tag: limitsSaid(question, skipped.slice(0, 1), { short: true })[0] } : undefined;
}

/**
 * The limit that leaves THIS option (an AI tool and a model) no room, or nothing: THE rule for it, for the option a
 * chat starts on (`pickRoute`) and the one it carries on on (`nextRoute`). A limit that names a model ("Weekly Fable
 * limit") holds back only that model; one that names none ("Weekly limit") holds back the whole tool. Only limits
 * that are current reach here (`UsageService.list`).
 */
function blockerOf(question: LimitsQuestion, route: Route): UsageLimit | undefined {
  return blockingLimit(limitsFor(question.limitsOf(route.runner), runnerWordsOf(question, route.runner), new Set(words(route.model ?? ''))), question.switchAtPercent, question.now);
}

/** What telling whether an option has room needs to know. */
export type LimitsQuestion = Pick<RouteQuestion, 'limitsOf' | 'modelsOf' | 'switchAtPercent' | 'now'>;

/** Whether an option (an AI tool and a model) has room: no current limit holds it back (`blockerOf`). */
export function hasRoom(question: LimitsQuestion, route: Route): boolean {
  return !blockerOf(question, route);
}

const runnerWordsOf = (question: LimitsQuestion, runner: string) => new Set([...MODEL_WORDS, ...question.modelsOf(runner).flatMap(words)]);

/** "Fri 5 pm", "Mon 9:30 am": when a limit starts again, in the owner's own time. */
export function resetSaid(at: number): string {
  const when = new Date(at);
  const hours = when.getHours();
  const minutes = when.getMinutes();
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][when.getDay()]} ${hours % 12 || 12}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''} ${hours < 12 ? 'am' : 'pm'}`;
}

/**
 * What the limits that held options back say, each once: THE wording for it. A limit of one model is said of that
 * model ("Fable on Claude Code is used up until Fri 5 pm"), a limit of the whole tool of the tool ("Claude Code's
 * weekly limit is used up until Fri 5 pm"); its label is said as it is, so "limit" is never said twice. `short`: for
 * the agent's card, without when it starts again.
 */
function limitsSaid(question: RouteQuestion, skipped: { route: Route; limit: UsageLimit }[], options: { short?: boolean } = {}): string[] {
  const now = question.now ?? Date.now();
  const lines = skipped.map(({ route, limit }) => {
    const model = limitModels(limit.label, runnerWordsOf(question, route.runner))[0];
    const what = model ? `${model.charAt(0).toUpperCase()}${model.slice(1)} on ${route.runner}` : `${route.runner}'s ${/^[A-Z][a-z]/.test(limit.label) ? limit.label.charAt(0).toLowerCase() + limit.label.slice(1) : limit.label}`;
    const used = limit.status === 'rejected' || limit.usedPercent >= 100 ? 'used up' : `at ${Math.round(limit.usedPercent)}%`;
    if (options.short) {
      return `${what} ${used}`;
    }
    return `${what} is ${used}${limit.resetsAt && limit.resetsAt > now ? ` until ${resetSaid(limit.resetsAt)}` : ''}`;
  });
  return lines.filter((line, index) => lines.indexOf(line) === index);
}

/**
 * Where a chat carries on after a usage limit cut its reply off: the agent's fallback list, in its order (its own
 * option first, then each fallback as the owner listed them), the first after the one it was on that has room. The
 * owner's order is the order: an option on another AI tool listed before one on the same tool comes first
 * (`sameTool` says which kind of move it is; both are made in the same chat, `SessionManager.afterUsageLimit`).
 * `tried`: options already cut off for this message, passed over too. With every option at its limit, the first
 * of them is still given, with `room: false`. Nothing when no option is left.
 */
export function nextRoute(question: RouteQuestion, current: Route, tried: Route[] = []): (RoutePick & { sameTool: boolean; room: boolean; from: Route }) | undefined {
  const { agent } = question;
  const out = new Set([current, ...tried].map(routeKey));
  const routes = routeOrder(agent, question.runners).filter((route) => question.runners.includes(route.runner) && !out.has(routeKey(route)));
  const room = routes.find((route) => !blockerOf(question, route));
  // (with every other option at its limit too, the first of them is still better than the one that just ran out)
  const next = room ?? routes[0];
  return next && { runner: next.runner, model: next.model, effort: next.runner === agent.agent ? agent.effort : undefined, sameTool: next.runner === current.runner, room: !!room, from: current, why: `${label(current)} ran out of usage, so ${agent.name} carries on on ${label(next)}.`, tag: `${current.model ?? current.runner} ran out of usage` };
}
