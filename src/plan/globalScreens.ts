import type { AgentSave, EditScope } from '../shared/contracts/team';
import type { HostEnv } from './hostEnv';
import { BASELINE_NOTE, RELEASE_NOTE, SETUP_IDS, TESTS_NOTE } from './screenSetup';
import type { subscriptionsHost } from './subscriptions';
import type { teamHost } from './team';

/** Global AI-subscription and agent-team handlers shared by both per-project engines and global-only server mode. */
export function globalScreenHandlers({
  env,
  subs,
  team,
}: {
  env: Pick<HostEnv, 'openToEdit'>;
  subs: ReturnType<typeof subscriptionsHost>;
  team: ReturnType<typeof teamHost>;
}) {
  return {
    'host.subs.get': async () => subs.get(),
    'host.subs.add': async () => ({ problem: await subs.add() }),
    'host.subs.update': async ({ name, version }: { name: string; version?: string }) => (void subs.update(name, version), {}),
    'host.subs.readModels': async ({ name }: { name?: string }) => (void subs.readModels(name), {}),
    'host.subs.remove': async ({ name }: { name: string }) => (await subs.remove(name), {}),
    'host.subs.edit': async () => (await subs.edit(), {}),
    'host.subs.signIn': async ({ name }: { name: string }) => (subs.signIn(name), {}),
    'host.team.get': async () => team.get(),
    'host.team.read': async ({ name, scope }: { name: string; scope?: EditScope }) => team.read(name, scope),
    'host.team.save': async (save: AgentSave) => team.save(save),
    'host.team.remove': async ({ name, scope }: { name: string; scope?: EditScope }) => team.remove(name, scope),
    'host.team.reset': async ({ name }: { name: string }) => team.reset(name),
    'host.team.openFile': async ({ name, scope }: { name: string; scope?: EditScope }) => {
      const file = team.fileOf(name, scope);
      if (file) {
        // ("Edit the file": the one way into an agent's source)
        await env.openToEdit(file);
      }
      return {};
    },
  };
}

/**
 * Whether a note is one `syncNotes` owns, and so may settle: a set-up note, the tests, release and baseline notes.
 * Every other note (the "What Relay did" note of adding a project, a line said once) is settled by whoever posted it.
 */
export const syncOwns = (id: string): boolean => id === TESTS_NOTE || id === RELEASE_NOTE || id.startsWith(BASELINE_NOTE) || SETUP_IDS.includes(id.split(':')[0]);
