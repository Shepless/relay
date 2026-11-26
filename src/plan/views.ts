import type { Runtime } from '../runtime/Runtime';
import { ViewHub, type ViewDef } from '../runtime/views/ViewHub';

/**
 * The views Relay's screens are kept current with (docs/plans/relay-app.md, A.6), the same in VS Code and in the app.
 * Each is made from what the screens read before, so nothing about what they say moves here; only how often it is
 * made (once, for every window), and how much of it is sent (what changed), does.
 */
export function screenViews(parts: { runtime: Runtime; plan: { get(): Promise<unknown> | unknown }; subs: { get(): unknown }; knowledge: { get(): unknown } }, log?: { warn(event: string, facts?: unknown): void }): ViewHub {
  const { runtime } = parts;
  const value = async <T>(answer: Promise<{ ok: boolean; value?: T }>) => {
    const settled = await answer;
    return settled.ok ? settled.value : undefined;
  };
  const defs: Record<string, ViewDef> = {
    // (a job starting or ending changes where its slice stands; a question asked in a chat is an item, so every table counts)
    plan: { build: () => parts.plan.get(), tables: 'all', topics: ['plan', 'team'], everyMs: 250 },
    dashboard: { build: () => value(runtime.request('dashboard.get', {})), tables: 'all', everyMs: 250 },
    proposals: { build: () => value(runtime.request('proposals.list', {})), tables: ['proposals'] },
    sessions: { build: () => value(runtime.request('sessions.list', {})), tables: ['sessions'], everyMs: 250 },
    subs: { build: () => parts.subs.get(), tables: ['usage_limits', 'sessions'], topics: ['subs', 'team'], everyMs: 500 },
    knowledge: { build: () => parts.knowledge.get(), topics: ['knowledge', 'team'] },
  };
  return new ViewHub(defs, log);
}
