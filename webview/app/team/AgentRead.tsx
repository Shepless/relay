import { Markdown } from '../Markdown';
import type { Team } from '../../../src/shared/contracts/team';
import { TIER_LABEL } from './TeamTab';
import { list, tierChoiceOf, yes } from './AgentValues';

/** What an agent may do, in a sentence (the levels are ACCESS_CHOICES). */
const ACCESS_SAID: Record<string, string> = { 'read-only': 'read only: it cannot change files', auto: 'changes files without asking', asks: 'asks you before each change' };

/**
 * What an agent's settings mean, in a few plain sentences: only what is set beyond the usual (the owner, 2026-11-29),
 * so no icon, no "no helpers", no 3 tries, no Relay's usual permissions, no knowledge of its own and nothing every
 * agent is given. Every setting, the usual ones too, is in Edit.
 */
export function agentSentences(team: Team, values: Record<string, string>, name?: string): string[] {
  const of = (key: string) => (values[key] ?? '').trim();
  const tier = tierChoiceOf(values, team.agents.find((agent) => agent.name === name)?.tier);
  const rounds = of('max-rounds');
  const topics = list(of('knowledge')).map((topic) => team.topics.find((known) => known.name === topic)?.title ?? topic);
  const handoffs = list(of('handoffs'));
  const effort = of('effort');
  return [
    tier ? `Runs on the ${TIER_LABEL[tier]} tier${effort ? `, thinking at ${effort}` : ''}` : effort ? `Thinks at ${effort}` : '',
    yes(of('default'), false) ? 'starts new chats' : '',
    yes(of('native-subagents'), true) ? "may use its AI tool's own helpers" : '',
    handoffs.length ? `may give work to ${handoffs.join(', ')}` : '',
    rounds && rounds !== '3' ? `${rounds} tries for a build, check and review` : '',
    ACCESS_SAID[of('access')] ?? '',
    topics.length ? `is given ${topics.join(', ')}` : '',
  ].filter(Boolean);
}

/**
 * An agent, read (the owner, 2026-11-29): its settings as a few sentences, only what is set beyond the usual, then
 * its instructions as they read. Edit turns the page into the form, which has every setting.
 */
export function AgentRead({ team, name, values, instructions }: { team: Team; name?: string; values: Record<string, string>; instructions: string }) {
  const said = agentSentences(team, values, name);
  return (
    <>
      {said.length ? <p className="agent-says">{said.join(' · ')}.</p> : null}
      <div className="agent-text">{instructions.trim() ? <Markdown text={instructions} /> : <p className="k-hint">It has no instructions of its own.</p>}</div>
    </>
  );
}
