import { workingFolder } from '../runtime/processes/workingFolder';
import { getAgentDefinitions } from '../config/AgentConfig';
import { fetchRegistry } from '../config/RegistryClient';
import { signInCli } from '../config/RunnerKind';
import { runnerKindOfCommand } from '../runtime/acp/dialects';
import type { Runtime } from '../runtime/Runtime';
import { readSettings } from '../shared/settings';
import { relayAgentsSetting, relaySetting } from '../utils/Workspace';
import type { HostEnv } from './hostEnv';
import { buildSubscriptions, commandOfListed, listedVersions, packageOf, runnerCatalogs, tiersUsing, withVersion, type SubscriptionFacts } from '../team/Subscriptions';

type RunnerConfig = { command: string; args?: string[]; env?: Record<string, string> };

/** What the host remembers of each tool between readings: a failed start and a note, with when each was made. */
export type ToolMemory = { failed: Set<string>; failedAt: Map<string, number>; notes: Map<string, unknown>; noteAt: Map<string, number> };

/**
 * Forgets what a newer reading or a successful start (`at`) has overtaken: a failure from before it no longer says
 * the tool "is not starting at all", and a note from before it (with its undo) no longer names the version to go back to.
 */
export function forgetBefore(memory: ToolMemory, name: string, at: number): void {
  if ((memory.failedAt.get(name) ?? Infinity) < at) {
    memory.failed.delete(name);
    memory.failedAt.delete(name);
  }
  if ((memory.noteAt.get(name) ?? Infinity) < at) {
    memory.notes.delete(name);
    memory.noteAt.delete(name);
  }
}
const TIER_NAME = { fast: 'Fast', standard: 'Standard', deep: 'Deep' } as const;

/** What removing a tool means: the tiers whose pool names it lose that entry (their other entries still run). */
export function removalDetail(tiers: (keyof typeof TIER_NAME)[]): string {
  if (!tiers.length) {
    return 'No model tier uses it.';
  }
  const names = tiers.map((tier) => TIER_NAME[tier]);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  return `The ${list} ${names.length === 1 ? 'tier uses' : 'tiers use'} it: ${names.length === 1 ? 'its pool loses' : 'their pools lose'} it, and a tier with nothing else set up has nowhere to run until another AI tool is added to it.`;
}

const WORKING = new Set(['starting', 'working']);

/** The Subscriptions tab's side of the host: the AI tools in `relay.agents`, and adding and removing them. */
export function subscriptionsHost(env: HostEnv, runtime: Runtime, changed: () => void) {
  const asking = new Set<string>();
  const failed = new Set<string>();
  const readAt = new Map<string, number>();
  const trying = new Map<string, string>();
  const notes = new Map<string, { text: string; bad: boolean; undo: string | null }>();
  const memory: ToolMemory = { failed, failedAt: new Map(), notes, noteAt: new Map() };
  const fail = (name: string) => (failed.add(name), memory.failedAt.set(name, Date.now()));
  let listed: Record<string, string> = {};
  const runners = () => relayAgentsSetting<RunnerConfig>();
  // (the tiers' pools, read where every other setting is: `relay.modelTiers.*`; none set: no tier uses any tool)
  const tierPools = () => readSettings((key) => relaySetting(key)).modelTiers();
  const facts = (): SubscriptionFacts => {
    const set = runners();
    const sessions = runtime.journal.listSessions();
    // (a chat of the tool that started since it failed, or since its note: what they say is out of date)
    for (const name of new Set([...failed, ...notes.keys()])) {
      const kind = runnerKindOfCommand(set[name]?.command ?? '', set[name]?.args ?? []);
      const started = Math.max(-Infinity, ...sessions.filter((session) => session.runnerKind === kind && session.runnerSessionId).map((session) => session.updatedAt));
      forgetBefore(memory, name, started);
    }
    return {
      runners: set,
      kindOf: (runner) => runnerKindOfCommand(set[runner]?.command ?? '', set[runner]?.args ?? []),
      agents: [...getAgentDefinitions().values()].filter((definition) => !definition.variantOf),
      tierPools: tierPools(),
      sessions: sessions.map((session) => ({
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
    const started = Date.now();
    const work = (async () => {
      const answer = await runtime.request('runners.probe', { name, runnerKind: runnerKindOfCommand(config.command, config.args ?? []), cwd });
      if (answer.ok && answer.value.read) {
        // (a newer reading: an older failure and note are forgotten)
        failed.delete(name);
        forgetBefore(memory, name, started);
        readAt.set(name, Date.now());
      } else {
        fail(name);
      }
    })()
      .catch(() => void fail(name))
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
        memory.failedAt.delete(name);
      }
    } catch {
      worked = false;
    }
    trying.delete(name);
    memory.noteAt.set(name, Date.now());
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
      // (with no tier pool set up, agents still run on their own AI tool: the old warning stands until the legacy path goes)
      const pools = tierPools();
      const users = pools ? [] : [...getAgentDefinitions().values()].filter((definition) => !definition.variantOf && definition.agent === name).map((definition) => definition.name);
      const detail = pools ? removalDetail(tiersUsing({ tierPools: pools }, name)) : users.length ? `${users.join(', ')} ${users.length === 1 ? 'runs' : 'run'} on it and will not start until ${users.length === 1 ? 'it is' : 'they are'} moved to another AI tool.` : 'No agent runs on it.';
      if (asked || (await env.confirm({ message: `Remove the subscription "${name}"?`, detail, action: 'Remove' }))) {
        delete set[name];
        await save(set);
      }
    },
    edit: () => env.openSettings('agents'),
    signIn(name: string): void {
      // (typed, not run: the user sees the command and presses Enter)
      const cli = signInCli(name);
      if (cli) {
        env.runInTerminal(`Sign in: ${name}`, cli, cwdNow());
      }
    },
  };
}
