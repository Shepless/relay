import type { RunnerCatalog, Subscription } from '../shared/contracts/subscriptions';
import type { UsageRow } from '../shared/contracts/usage';
import { MODEL_TIERS, type ModelTier } from '../shared/settings';

/**
 * The Subscriptions tab's model and the agent editor's choices, worked out from what is set up
 * and what Relay has seen. Pure: everything is passed in.
 */
export interface SubscriptionFacts {
  /** `relay.agents`: each AI tool and the command that starts it. */
  runners: Record<string, { command: string; args?: string[] }>;
  kindOf(runner: string): string;
  /** The team: who runs on what, and who falls back to what. */
  agents: { name: string; agent: string; model?: string; fallbacks: string[] }[];
  /** Each global model tier's ordered pool of "Tool/model" entries (`relay.modelTiers`); none set up: no tier uses any tool. */
  tierPools?: Partial<Record<ModelTier, string[]>>;
  /** Every chat Relay knows, oldest first: which tool it is on, whether it is open, and what the tool offered. */
  sessions: { runnerKind: string; working: boolean; options: { category: string; values: { id: string; label: string }[] }[] }[];
  /** What each tool said it offers when Relay asked it directly, by the tool's name. */
  asked?: Record<string, { category: string; values: { id: string; label: string }[] }[]>;
  /** Tools being asked right now, and tools that could not be asked. */
  asking?: Set<string>;
  failed?: Set<string>;
  /** When each tool's models were last read (this run of Relay). */
  readAt?: Map<string, number>;
  /** The versions the public list of tools names, by package. */
  listed?: Record<string, string>;
  /** A version being tried for a tool, and what the last update of a tool did. */
  trying?: Map<string, string>;
  notes?: Map<string, { text: string; bad: boolean; undo: string | null }>;
  usage: UsageRow[];
  /** Who each kind of tool says is signed in. */
  accounts?: Record<string, { label: string | null; email: string | null; plan: string | null }>;
}

const USAGE_KINDS = new Set(['claude', 'codex', 'antigravity']);

/** What a tool offered the last time a chat started on it. */
function offered(facts: SubscriptionFacts, kind: string, category: string, name?: string): { id: string; label: string }[] {
  // What the tool itself answered is exact; a chat on a tool of the same kind is the next best thing
  const direct = name ? facts.asked?.[name]?.find((option) => option.category === category)?.values : undefined;
  if (direct?.length) {
    return direct;
  }
  const last = facts.sessions.filter((session) => session.runnerKind === kind && session.options.some((option) => option.category === category)).at(-1);
  return last?.options.find((option) => option.category === category)?.values ?? [];
}

/** The models the team's files name for a tool: its agents' own, and the ones others fall back to. */
function named(facts: SubscriptionFacts, runner: string): string[] {
  const names = Object.keys(facts.runners);
  return [
    ...new Set(
      facts.agents.flatMap((agent) => [
        agent.agent === runner ? agent.model : undefined,
        ...agent.fallbacks.map((entry) => {
          const other = names.find((name) => entry.startsWith(`${name}/`));
          return other ? (other === runner ? entry.slice(other.length + 1) : undefined) : agent.agent === runner ? entry : undefined;
        }),
      ]),
    ),
  ].filter((model): model is string => !!model);
}

/** The tiers whose pool names a tool ("Tool/model"), fastest first. */
export function tiersUsing(facts: Pick<SubscriptionFacts, 'tierPools'>, runner: string): ModelTier[] {
  return MODEL_TIERS.filter((tier) => (facts.tierPools?.[tier] ?? []).some((entry) => entry.startsWith(`${runner}/`)));
}

export function buildSubscriptions(facts: SubscriptionFacts): Subscription[] {
  return Object.entries(facts.runners).map(([name, config]) => {
    const kind = facts.kindOf(name);
    return {
      name,
      kind,
      command: [config.command, ...(config.args ?? [])].join(' '),
      account: facts.accounts?.[kind] ?? null,
      working: facts.sessions.filter((session) => session.runnerKind === kind && session.working).length,
      limits: facts.usage.filter((row) => row.runnerKind === kind),
      usageSupported: USAGE_KINDS.has(kind),
      models: offered(facts, kind, 'model', name),
      modelsState: facts.asking?.has(name) ? 'reading' : offered(facts, kind, 'model', name).length ? 'read' : facts.failed?.has(name) ? 'failed' : 'unknown',
      modelsReadAt: facts.readAt?.get(name) ?? null,
      version: { ...versionOf(config, facts.listed ?? {}), trying: facts.trying?.get(name) ?? null, note: facts.notes?.get(name) ?? null },
      // (those that run on it, and, apart, those that only fall back to it when their own runs out: the owner, 2026-11-29)
      agents: facts.agents.filter((agent) => agent.agent === name).map((agent) => agent.name),
      fallbacks: facts.agents.filter((agent) => agent.agent !== name && agent.fallbacks.some((entry) => entry.startsWith(`${name}/`))).map((agent) => agent.name),
      tiers: tiersUsing(facts, name),
    };
  });
}

const EFFORTS = ['low', 'medium', 'high'];

/**
 * The choices the agent editor offers for each tool: what the tool itself offered last time, and
 * the models the team's files already name (so a tool that has never been started still has some).
 */
export function runnerCatalogs(facts: SubscriptionFacts): Record<string, RunnerCatalog> {
  return Object.fromEntries(
    Object.keys(facts.runners).map((name) => {
      const kind = facts.kindOf(name);
      const models = offered(facts, kind, 'model', name);
      const known = new Set(models.flatMap((model) => [model.id.toLowerCase(), model.label.toLowerCase()]));
      const efforts = offered(facts, kind, 'effort', name).map((value) => value.id);
      return [
        name,
        {
          models: [...models, ...named(facts, name).filter((model) => !known.has(model.toLowerCase())).map((model) => ({ id: model, label: model }))],
          efforts: efforts.length ? efforts : EFFORTS,
          modes: offered(facts, kind, 'permission_mode', name).map((value) => value.id),
        },
      ];
    }),
  );
}

/** The package a tool is started from, and the version asked for: none, or a tag such as "latest", means the newest. */
export interface PackageSpec {
  package: string;
  /** A fixed version, or null when the command takes whatever is newest. */
  version: string | null;
  /** Where in the arguments the package is named. */
  index: number;
  runner: 'npx' | 'uvx';
}

const FIXED = /^\d+(\.\d+)*([-+.][0-9A-Za-z.-]+)?$/;

/** Reads the package and version out of a start command, when the tool is started with a package runner. */
export function packageOf(config: { command: string; args?: string[] }): PackageSpec | undefined {
  const runner = /(^|[\\/])npx(\.cmd)?$/.test(config.command) ? 'npx' : /(^|[\\/])uvx(\.exe)?$/.test(config.command) ? 'uvx' : undefined;
  const args = config.args ?? [];
  const index = args.findIndex((arg) => !arg.startsWith('-'));
  if (!runner || index < 0) {
    return undefined;
  }
  const match = runner === 'npx' ? /^((?:@[^@/\s]+\/)?[^@/\s]+)(?:@(.+))?$/.exec(args[index]) : /^([^=@\s]+)(?:(?:==|@)(.+))?$/.exec(args[index]);
  return match ? { package: match[1], version: match[2] && FIXED.test(match[2]) ? match[2] : null, index, runner } : undefined;
}

/** The same start command on another version; "latest" means whatever is newest. */
export function withVersion<T extends { command: string; args?: string[] }>(config: T, version: string): T {
  const spec = packageOf(config);
  if (!spec) {
    return config;
  }
  const args = [...(config.args ?? [])];
  args[spec.index] = spec.runner === 'npx' ? `${spec.package}@${version}` : version === 'latest' ? spec.package : `${spec.package}==${version}`;
  return { ...config, args };
}

/** Whether version `a` is later than `b`, comparing their numbers part by part. */
export function laterThan(a: string, b: string): boolean {
  const parts = (version: string) => version.split(/[.+-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : -1));
  const [x, y] = [parts(a), parts(b)];
  for (let at = 0; at < Math.max(x.length, y.length); at++) {
    if ((x[at] ?? 0) !== (y[at] ?? 0)) {
      return (x[at] ?? 0) > (y[at] ?? 0);
    }
  }
  return false;
}

/** The versions the public list of tools names, by package. */
export function listedVersions(entries: { distribution?: { npx?: { package: string }; uvx?: { package: string } } }[]): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const entry of entries) {
    for (const [runner, start] of [['npx', entry.distribution?.npx], ['uvx', entry.distribution?.uvx]] as const) {
      const spec = start?.package ? packageOf({ command: runner, args: [start.package] }) : undefined;
      if (spec?.version) {
        versions[spec.package] = spec.version;
      }
    }
  }
  return versions;
}

/** Where a tool stands on versions: fixed or taking the newest, and whether the listed version is one to move to. */
export function versionOf(config: { command: string; args?: string[] }, listed: Record<string, string>): { kind: 'fixed' | 'newest' | 'own'; current: string | null; available: string | null } {
  const spec = packageOf(config);
  if (!spec) {
    return { kind: 'own', current: null, available: null };
  }
  const known = listed[spec.package] ?? null;
  if (!spec.version) {
    return { kind: 'newest', current: null, available: known };
  }
  return { kind: 'fixed', current: spec.version, available: known && laterThan(known, spec.version) ? known : null };
}

/**
 * The command that starts a tool from the public list, on the version the list names: Relay stays
 * on that version until the user updates. A tool published only as a download has no command Relay
 * can make up, so the user gives its command themselves.
 */
export function commandOfListed(entry: { distribution?: { npx?: { package: string; args?: string[]; env?: Record<string, string> }; uvx?: { package: string; args?: string[]; env?: Record<string, string> } } }): { command: string; args: string[]; env: Record<string, string> } | undefined {
  const { npx, uvx } = entry.distribution ?? {};
  if (npx?.package) {
    return { command: 'npx', args: [npx.package, ...(npx.args ?? [])], env: npx.env ?? {} };
  }
  if (uvx?.package) {
    return { command: 'uvx', args: [uvx.package, ...(uvx.args ?? [])], env: uvx.env ?? {} };
  }
  return undefined;
}
