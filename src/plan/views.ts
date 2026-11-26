import type { Runtime } from '../runtime/Runtime';
import { ViewHub, type ViewDef } from '../runtime/views/ViewHub';
import type { HostRequestName } from '../shared/contracts/webviewProtocol';

/**
 * The views Relay's screens are kept current with (docs/plans/relay-app.md, A.6), the same in VS Code and in the app.
 * Each is made by the very handler that answers the screen's request for it, so nothing about what a screen says
 * moves here: only how often it is made (once, for every window) and how much of it is sent (what changed).
 */
export function screenViews(parts: { runtime: Runtime; handler(name: HostRequestName): ((params: object) => Promise<unknown>) | undefined }, log?: { warn(event: string, facts?: unknown): void }): ViewHub {
  const { runtime } = parts;
  const runtimeValue = async (name: 'dashboard.get' | 'proposals.list' | 'sessions.list') => {
    const answer = await runtime.request(name, {});
    return answer.ok ? answer.value : undefined;
  };
  const host = (name: HostRequestName) => () => parts.handler(name)?.({});
  const defs: Record<string, ViewDef> = {
    // (a job starting or ending changes where its slice stands; a question asked in a chat is an item, so every table counts)
    plan: { build: host('host.plan.get'), tables: 'all', topics: ['plan', 'team'], everyMs: 250 },
    dashboard: { build: () => runtimeValue('dashboard.get'), tables: 'all', everyMs: 250 },
    proposals: { build: () => runtimeValue('proposals.list'), tables: ['proposals'] },
    sessions: { build: () => runtimeValue('sessions.list'), tables: ['sessions'], everyMs: 250 },
    subs: { build: host('host.subs.get'), tables: ['usage_limits', 'sessions'], topics: ['subs', 'team'], everyMs: 500 },
    knowledge: { build: host('host.knowledge.get'), topics: ['knowledge', 'team'] },
    team: { build: host('host.team.get'), topics: ['team', 'subs'] },
    setup: { build: host('host.setup.get'), topics: ['setup', 'team', 'plan'] },
    health: { build: host('host.health.get'), topics: ['health'] },
  };
  return new ViewHub(defs, log);
}
