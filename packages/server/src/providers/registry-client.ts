// The ACP Registry: the public list of ACP agents and how each is started. Fetched at most every 5 minutes; when it
// cannot be reached the last list read (or none) is served, so presets and custom commands never depend on it.
import { launchConfigProblems, type LaunchConfig, type RegistryAgent } from '@relay-v3/contract';
import type { ProviderTools } from './types';
import { asObject, messageOf, type Json } from './json';
import { isValidVersion, parsePackageSpec } from './version';

const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;

const asText = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

function envOf(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(asObject(value) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/** How a `distribution.npx` or `distribution.uvx` entry starts its package; null for a binary-only agent. */
function launchOf(distribution: Json | null): LaunchConfig | null {
  for (const [key, command, flags] of [['npx', 'npx', ['-y']], ['uvx', 'uvx', []]] as const) {
    const entry = asObject(distribution?.[key]);
    const pkg = asText(entry?.['package']);
    if (pkg === null) continue;
    const launch = { command, args: [...flags, pkg, ...asStrings(entry?.['args'])], env: envOf(entry?.['env']) };
    return launchConfigProblems(launch).length === 0 && parsePackageSpec(launch) ? launch : null;
  }
  return null;
}

/** The version an agent lists, else the one its package pins; null when neither is a version. */
function versionOf(agent: Json, pinned: string | null): string | null {
  const version = asText(agent['version']) ?? pinned;
  return version !== null && isValidVersion(version) ? version : null;
}

/** The package facts of a registry launch: which package it runs, at which pinned version, updated how. */
function packageFacts(launch: LaunchConfig | null): Pick<RegistryAgent, 'packageName' | 'updateKind'> & { pinned: string | null } {
  const spec = launch === null ? null : parsePackageSpec(launch);
  return spec ? { packageName: spec.packageName, updateKind: spec.kind, pinned: spec.version } : { packageName: null, updateKind: 'own', pinned: null };
}

function agentOf(entry: unknown): RegistryAgent[] {
  const agent = asObject(entry);
  const id = asText(agent?.['id']);
  if (agent === null || id === null) return [];
  const launch = launchOf(asObject(agent['distribution']));
  const { packageName, updateKind, pinned } = packageFacts(launch);
  return [{
    id,
    name: asText(agent['name']) ?? id,
    description: asText(agent['description']) ?? '',
    website: asText(agent['website']) ?? asText(agent['repository']),
    launch,
    version: versionOf(agent, pinned),
    packageName,
    updateKind,
  }];
}

/** Every agent a registry document lists that Relay can describe. */
function parseRegistry(document: unknown): RegistryAgent[] {
  const agents = asObject(document)?.['agents'];
  return Array.isArray(agents) ? agents.flatMap(agentOf) : [];
}

export class RegistryClient {
  private cached: { agents: RegistryAgent[]; fetchedAt: number } | null = null;
  private fetching: Promise<void> | null = null;
  /** When the registry was last asked, read or not: an unreachable one is not asked again on every call. */
  private askedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly tools: Pick<ProviderTools, 'fetchJson'>,
    private readonly now: () => number = Date.now,
  ) {}

  /** The registry's agents, asked again 5 minutes after it was last asked, or when `refresh` asks; the last list when offline. */
  async agents(refresh = false): Promise<{ agents: RegistryAgent[]; fetchedAt: number | null }> {
    if (refresh || this.now() - this.askedAt >= TTL_MS) this.fetching ??= this.fetchOnce().finally(() => (this.fetching = null));
    // a fetch under way is waited for: a caller arriving meanwhile gets what it reads, not the list before it
    await this.fetching;
    return { agents: this.cached?.agents ?? [], fetchedAt: this.cached?.fetchedAt ?? null };
  }

  /** The version the registry lists for each package and each agent id. */
  async listedVersions(): Promise<ReadonlyMap<string, string>> {
    const { agents } = await this.agents();
    const listed = new Map<string, string>();
    for (const agent of agents) {
      if (agent.version === null) continue;
      listed.set(agent.id, agent.version);
      if (agent.packageName !== null) listed.set(agent.packageName, agent.version);
    }
    return listed;
  }

  private async fetchOnce(): Promise<void> {
    this.askedAt = this.now();
    try {
      const agents = parseRegistry(await this.tools.fetchJson(REGISTRY_URL, FETCH_TIMEOUT_MS));
      this.cached = { agents, fetchedAt: this.now() };
    } catch (error) {
      console.error(`relay-server: ACP Registry unreachable, serving the last list read: ${messageOf(error)}`);
    }
  }
}
