import type { AgentSource, Team, TeamAgent } from '../../../src/shared/contracts/team';
import { TIER_LABEL } from './TeamTab';

export const list = (text: string | undefined) => (text ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);

/** An agent's tier: one of the three global model tiers (Model tiers in Global Settings decide what each runs on). */
export type TierChoice = 'fast' | 'standard' | 'deep';
export const TIER_CHOICES: { value: TierChoice; label: string }[] = (['fast', 'standard', 'deep'] as const).map((value) => ({ value, label: TIER_LABEL[value] }));
export const tierWordOf = (value: string | undefined): TierChoice | null => {
  const word = (value ?? '').trim().toLowerCase();
  return TIER_CHOICES.some((choice) => choice.value === word) ? (word as TierChoice) : null;
};

/** Which tier the form shows pressed: the file's own tier, else the tier the team view resolved for the agent, else none (''). */
export function tierChoiceOf(values: Record<string, string>, resolved: TierChoice | null | undefined): TierChoice | '' {
  return tierWordOf(values.tier) ?? resolved ?? '';
}

/** How hard an agent may think: the tier's own effort (nothing written), or one of these. */
export const EFFORTS = ['low', 'medium', 'high'];

/** Keys an agent file may still hold that no longer decide anything (the tiers alone decide where it runs): never shown, never sent. */
const DEAD_KEYS = ['agent', 'model', 'fallbacks'];
/** What the form edits of an agent file: everything it holds but the dead keys. */
export function formValuesOf(own: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(own).filter(([key]) => !DEAD_KEYS.includes(key)));
}

export const yes = (value: string | undefined, fallback: boolean) => (value === undefined || value === '' ? fallback : /^(true|yes|on)$/i.test(value));

const ACCESS_TO_TEAM: Record<string, TeamAgent['access']> = { 'read-only': 'read', auto: 'auto', asks: 'ask' };
const sortAgents = (agents: TeamAgent[]) =>
  [...agents].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.handoffs.length > 0) - Number(a.handoffs.length > 0) || a.name.localeCompare(b.name));

function buildTeamAgent(name: string, values: Record<string, string>, existing: TeamAgent | undefined): TeamAgent {
  const value = (key: string) => (values[key] ?? '').trim();
  const access = ACCESS_TO_TEAM[value('access')] ?? null;
  const builtin = existing?.source === 'builtin' || existing?.source === 'builtin_changed';
  const source: AgentSource = builtin ? 'builtin_changed' : 'yours';
  return {
    name,
    description: value('description') || null,
    icon: value('icon') || null,
    effort: value('effort') || null,
    mode: existing?.mode ?? null,
    // (a placeholder shown until the real team arrives: the server's `defaultTierOf` stays the one rule)
    tier: tierWordOf(value('tier')) ?? existing?.tier ?? 'standard',
    handoffs: list(value('handoffs')).filter((entry) => entry !== name),
    knowledge: list(value('knowledge')),
    maxRounds: Math.max(1, Number.parseInt(value('max-rounds'), 10) || 3),
    readOnly: access === 'read',
    access,
    isDefault: yes(value('default'), false),
    nativeSubagents: yes(value('native-subagents'), true),
    source,
    canReset: builtin || (existing?.canReset ?? false),
    checks: existing?.checks ?? [],
  };
}

/** Applies a saved global agent edit onto the cached `team` view so AgentList updates immediately. */
export function applySaveToTeam(team: Team, opts: { name: string; values: Record<string, string> }): Team {
  const existing = team.agents.find((candidate) => candidate.name === opts.name);
  const updated = buildTeamAgent(opts.name, opts.values, existing);
  const agents = sortAgents(existing ? team.agents.map((candidate) => (candidate.name === opts.name ? updated : candidate)) : [...team.agents, updated]);
  return { ...team, agents };
}

/**
 * Whether the real team shows a save: its tier is compared only when the form picked one, never against
 * the placeholder (with none picked, the server's `defaultTierOf` decides).
 */
export const saveShown = (trimmed: string, expected: TeamAgent | undefined, picked: TierChoice | null) => (real: Team) => {
  const actual = real.agents.find((candidate) => candidate.name === trimmed);
  if (!actual || !expected) {
    return false;
  }
  return (
    actual.effort === expected.effort &&
    actual.description === expected.description &&
    actual.icon === expected.icon &&
    actual.isDefault === expected.isDefault &&
    actual.access === expected.access &&
    actual.maxRounds === expected.maxRounds &&
    actual.nativeSubagents === expected.nativeSubagents &&
    (!picked || actual.tier === picked)
  );
};

/** Applies a global agent removal onto the cached `team` view immediately. */
export function applyRemoveFromTeam(team: Team, opts: { name: string }): Team {
  return { ...team, agents: team.agents.filter((candidate) => candidate.name !== opts.name) };
}
