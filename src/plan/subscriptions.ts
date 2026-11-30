import { workingFolder } from '../runtime/processes/workingFolder';
import { getAgentDefinitions } from '../config/AgentConfig';
import { fetchRegistry } from '../config/RegistryClient';
import { signInCli } from '../config/RunnerKind';
import { runnerKindOfCommand } from '../runtime/acp/dialects';
import type { Runtime } from '../runtime/Runtime';
import { relayAgentsSetting } from '../utils/Workspace';
import type { HostEnv } from './hostEnv';
import { buildSubscriptions, commandOfListed, listedVersions, packageOf, runnerCatalogs, withVersion, type SubscriptionFacts } from '../team/Subscriptions';

type RunnerConfig = { command: string; args?: string[]; env?: Record<string, string> };
const WORKING = new Set(['starting', 'working']);

/** The Subscriptions tab's side of the host: the AI tools in `relay.agents`, and adding and removing them. */
export function subscriptionsHost(env: HostEnv, runtime: Runtime, changed: () => void) {
  const asking = new Set<string>();
  const failed = new Set<string>();
  const readAt = new Map<string, number>();
  const trying = new Map<string, string>();
  const notes = new Map<string, { text: string; bad: boolean; undo: string | null }>();
  let listed: Record<string, string> = {};
  const runners = () => relayAgentsSetting<RunnerConfig>();
  const facts = (): SubscriptionFacts => {
    const set = runners();
    return {
      runners: set,
      kindOf: (runner) => runnerKindOfCommand(set[runner]?.command ?? '', set[runner]?.args ?? []),
      agents: [...getAgentDefinitions().values()].filter((definition) => !definition.variantOf),
      sessions: runtime.journal.listSessions().map((session) => ({
        runnerKind: session.runnerKind,
        working: WORKING.has(session.state),
        options: (Array.isArray(session.runner?.options) ? session.runner.options : []) as SubscriptionFacts['sessions'][number]['options'],
      })),
      usage: runtime.usage.list(),
      accounts: runtime.accounts(),
      asked: Object.fromEntries(runtime.offered().map((entry) => [entry.name, entry.options as SubscriptionFacts['sessions'][number]['options']])),
      asking,
      failed,
      readAt,
      listed,
      trying,
      notes,
    };
  };
  const save = (set: Record<string, RunnerConfig>) => env.writeAgents(set);

  /**
   * Asks each AI tool what it offers: the tool is started and closed again, no message is sent.
   * Every tool is asked at the same time, so the slowest one sets how long it takes, not the sum.
   * Run when a place that shows them is opened and the last reading is old (`readings.ts`), when a tool is added or
   * moved to another version, and on request: never on a timer.
   */
  const inFlight = new Map<string, Promise<void>>();
  const readOne = (name: string, config: RunnerConfig, cwd: string): Promise<void> => {
    const running = inFlight.get(name);
    if (running) {
      return running;
    }
    asking.add(name);
    const work = (async () => {
      const answer = await runtime.request('runners.probe', { name, runnerKind: runnerKindOfCommand(config.command, config.args ?? []), cwd });
      if (answer.ok && answer.value.read) {
        failed.delete(name);
        readAt.set(name, Date.now());
      } else {
        failed.add(name);
      }
    })()
      .catch(() => void failed.add(name))
      .finally(() => {
        asking.delete(name);
        inFlight.delete(name);
        changed();
      });
    inFlight.set(name, work);
    return work;
  };
  /** The versions the public list of tools names. A failed read keeps the last one. */
  const readVersions = async (): Promise<void> => {
    const entries = await fetchRegistry();
    if (entries.length) {
      listed = listedVersions(entries);
      changed();
    }
  };
  // (a probe starts in the project, else in Relay's own empty folder: never the home folder, `workingFolder`)
  const cwdNow = () => workingFolder(env.root());

  /**
   * Moves a tool to another version, safely: the version is started and asked for its models first,
   * and the setting is changed only if that works. A version that does not start changes nothing.
   */
  const update = async (name: string, wanted?: string): Promise<void> => {
    const config = runners()[name];
    const spec = config && packageOf(config);
    const target = wanted ?? (spec ? listed[spec.package] : undefined);
    if (!config || !spec || !target || trying.has(name)) {
      return;
    }
    const before = spec.version ?? 'latest';
    const say = (version: string) => (version === 'latest' ? 'the newest version' : version);
    trying.set(name, target);
    notes.delete(name);
    changed();
    await inFlight.get(name);
    const candidate = withVersion(config, target);
    let worked = false;
    try {
      const answer = await runtime.request('runners.probe', { name, runnerKind: runnerKindOfCommand(candidate.command, candidate.args ?? []), cwd: cwdNow(), launch: { command: candidate.command, args: candidate.args ?? [], env: candidate.env } });
      worked = answer.ok && answer.value.read;
      if (worked) {
        await save({ ...runners(), [name]: candidate });
        failed.delete(name);
      }
    } catch {
      worked = false;
    }
    trying.delete(name);
    notes.set(
      name,
      worked
        ? { text: target === 'latest' ? `${name} now takes the newest version as soon as it is released.` : `${name} is now on ${target}. It was tried first and it started.`, bad: false, undo: before === target ? null : before }
        : failed.has(name)
          ? { text: `${say(target)} could not be tried, because ${name} is not starting at all at the moment. It may need signing in. Nothing was changed.`, bad: true, undo: null }
          : { text: `${say(target)} did not start, so ${name} stays on ${say(before)}. Nothing was changed.`, bad: true, undo: null },
    );
    changed();
  };

  const readModels = async (only?: string): Promise<void> => {
    // (a quiet start, RELAY_NO_PROBE=1: no AI tool is started and the public list is not fetched until the owner writes)
    if (runtime.quiet) {
      return;
    }
    const cwd = cwdNow();
    const set = runners();
    void readVersions();
    const all = Object.keys(set)
      .filter((candidate) => !only || candidate === only)
      .map((name) => readOne(name, set[name], cwd));
    changed();
    await Promise.all(all);
  };

  return {
    readModels,
    update,
    get: () => buildSubscriptions(facts()),
    catalogs: () => runnerCatalogs(facts()),
    async add(): Promise<string | null> {
      // The public list of tools that speak the agent protocol, or a command of the user's own
      const OWN = 'Type a command yourself…';
      const listed = await env.withProgress('Relay: reading the list of AI tools…', () => fetchRegistry());
      const picked = await env.pick(
        [
          ...listed.map((entry) => {
            const start = commandOfListed(entry);
            return { label: entry.name, description: start ? [start.command, ...start.args].join(' ') : 'install it yourself, then give its command', detail: entry.description ?? '', entry, start };
          }),
          { label: OWN, description: '', detail: 'For a tool that is not in the list', entry: undefined, start: undefined },
        ],
        { title: 'Add a subscription', placeHolder: 'Which AI tool?' },
      );
      if (!picked) {
        return null;
      }
      let start = picked.start;
      if (!start) {
        const line = await env.ask({
          title: 'Add a subscription',
          prompt: picked.entry ? `${picked.entry.name} is not published as a package. Install it${picked.entry.website ? ` (${picked.entry.website})` : ''}, then give the command that starts it in agent protocol mode` : 'The command that starts the tool in agent protocol mode',
          placeHolder: 'npx -y @my-org/agent',
        });
        const [command, ...args] = line?.trim().split(/\s+/).filter(Boolean) ?? [];
        if (!command) {
          return null;
        }
        start = { command, args, env: {} };
      }
      const set = runners();
      const name = await env.ask({ title: 'Add a subscription', prompt: 'What to call it', value: picked.entry?.name ?? '' });
      if (!name?.trim()) {
        return null;
      }
      // (checked once given: a name names one tool, and is used in agent files as is)
      if (name.includes('/') || name.includes('@')) {
        return 'A name may not contain / or @.';
      }
      if (set[name.trim()]) {
        return `There is already a subscription called "${name.trim()}".`;
      }
      try {
        await save({ ...set, [name.trim()]: start });
        env.notify(`Added the subscription "${name.trim()}". Use Sign in on its card if it needs it.`);
        void readModels(name.trim());
        return null;
      } catch (error) {
        // (said on the Subscriptions tab, where it was asked for)
        return `The subscription could not be added: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    async remove(name: string, /** Asked already, on a card of Lead's the owner clicked: not asked again. */ asked = false): Promise<void> {
      const set = runners();
      if (!set[name]) {
        return;
      }
      const users = [...getAgentDefinitions().values()].filter((definition) => !definition.variantOf && definition.agent === name).map((definition) => definition.name);
      const detail = users.length ? `${users.join(', ')} ${users.length === 1 ? 'runs' : 'run'} on it and will not start until ${users.length === 1 ? 'it is' : 'they are'} moved to another AI tool.` : 'No agent runs on it.';
      if (asked || (await env.confirm({ message: `Remove the subscription "${name}"?`, detail, action: 'Remove' }))) {
        delete set[name];
        await save(set);
      }
    },
    edit: () => env.openSettings('agents'),
    signIn(name: string): void {
      // (typed, not run: the user sees the command and presses Enter)
      env.runInTerminal(`Sign in: ${name}`, signInCli(name), cwdNow());
    },
  };
}
