import type { StoredChat } from './RelayChatStore';

/**
 * Whether an imported chat can be dropped when sessions are re-listed: never one the user
 * used (a turn added in Relay), renamed or archived, nor one of Relay's own sessions; only
 * an external session its runner no longer lists (deleted in its CLI), or a runner's session
 * an earlier import filed under an agent (`agent-…`, not Relay's own).
 */
export function shouldPrune(
  c: Pick<StoredChat, 'id' | 'turns' | 'replayedTurns' | 'renamed' | 'archived' | 'external' | 'agentName' | 'agentSessionId'>,
  listed: Set<string>, listedRunners: Set<string>, relayIds: Set<string>,
): boolean {
  const unused = c.turns.length <= (c.replayedTurns ?? 0) && !c.renamed && !c.archived;
  if (!unused || !c.agentSessionId) { return false; }
  const stale = !!c.external && !!c.agentName && listedRunners.has(c.agentName) && !listed.has(c.agentSessionId);
  const misfiled = c.id.startsWith('agent-') && !relayIds.has(c.agentSessionId);
  return stale || misfiled;
}
