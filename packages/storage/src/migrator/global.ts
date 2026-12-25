// v2's host-wide configuration (`settings.json`, `projects.json`, `push-subscriptions.json` and
// the `usage_limits` of every v2 store) written into a fresh v3 `global.db` through the GlobalStore's own parts.
import { launchConfigProblems, RPC_CATALOG, subscriptionSecretKeyProblems, type LaunchConfig } from '@relay-v3/contract';
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openGlobalStore, type GlobalStore } from '../global/store';
import { builtInSubscription, type QuotaWindowInput, type SubscriptionInput } from '../global/subscriptions';
import { groupBy } from '../group-by';
import { assertIntegrity } from './integrity';
import type { MigrationReport } from './report';
import { isSecretKey } from './secret-key';
import { attachReadOnly, readJson } from './source';
import { builtInWorkflows, readTiers, runnerOf, type V2Settings } from './workflows';

/** A project as v2's `projects.json` lists it. */
export interface V2Project {
  readonly id: string;
  readonly root: string;
  readonly name: string;
}

/** The v2 store of a project, under the v2 home. */
export const v2ProjectStore = (v2Home: string, projectId: string): string => join(v2Home, 'projects', projectId, 'relay.db');

/** The background knowledge-upkeep settings v3 retires: a manual refresh runs on the Research workflow's investigate step now. */
const RETIRED_SETTINGS = [
  'knowledge.checkSources', 'knowledge.deepWhenShareFlagged', 'knowledge.deepPerDay',
  'knowledge.deepBelowUsagePercent', 'knowledge.quickRunsOn', 'knowledge.deepRunsOn',
];
const TIER_SETTING = /^modelTiers\./;

const V2_SPILL_DEFAULT = 95;
const V3_SPILL_DEFAULT = 80;

/** Migrates the v2 home's host-wide state into a new `global.db` at `path`; returns the projects v2 listed. */
export function migrateGlobal(v2Home: string, path: string, now: () => number, report: MigrationReport): V2Project[] {
  const settings = readJson<V2Settings>(join(v2Home, 'settings.json'), {});
  const projects = readJson<V2Project[]>(join(v2Home, 'projects.json'), []);
  const { conn, store } = openGlobalStore(path, now);
  try {
    const tiers = readTiers(settings, report);
    for (const definition of builtInWorkflows(tiers)) store.workflows.save(definition);
    report.workflows = store.workflows.list().length;
    store.settings.set({ ...carriedSettings(settings, report), leadDefault: tiers.standard[0] ?? null, spillWatermarkPercent: spillOf(settings) });
    report.droppedSettings.push(...Object.keys(settings).filter((key) => RETIRED_SETTINGS.includes(key) || TIER_SETTING.test(key)).sort());
    projects.forEach((project, position) => store.projects.add({ id: project.id, name: project.name, path: project.root, position }));
    savePushSubscriptions(store, v2Home);
    for (const tool of v2Tools(settings, report)) store.subscriptions.save(tool);
    saveFreshestUsage(store, conn.db, v2Home, projects, report);
    assertIntegrity(conn.db, 'global.db');
  } finally {
    conn.db.close();
  }
  return projects;
}

type SettingsChanges = Parameters<GlobalStore['settings']['set']>[0];

/** The v2 settings v3 keeps under the same names: the theme and the notification choices. */
const CARRIED_SETTINGS = ['theme', 'notify', 'notifyEvents'] as const;

/** Each carried v2 setting v3 accepts, checked by the contract's own rule; one it does not is left at v3's default and reported. */
function carriedSettings(settings: V2Settings, report: MigrationReport): SettingsChanges {
  let carried: SettingsChanges = {};
  for (const key of CARRIED_SETTINGS) {
    const value = settings[key];
    if (value === undefined) continue;
    try {
      carried = { ...carried, ...RPC_CATALOG['global.settings.set'].input.parse({ changes: { [key]: value } }).changes };
    } catch {
      report.anomalies.push(`setting ${key} ${JSON.stringify(value)} is not valid in v3: the default is used`);
    }
  }
  return carried;
}

/** v2's own spill override when it set one in range other than its old default; otherwise v3's default. */
function spillOf(settings: V2Settings): number {
  const percent = settings['fallbacks.switchAtPercent'];
  const kept = typeof percent === 'number' && Number.isInteger(percent) && percent >= 1 && percent <= 100 && percent !== V2_SPILL_DEFAULT;
  return kept ? percent : V3_SPILL_DEFAULT;
}

interface V2PushSubscription {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

function savePushSubscriptions(store: GlobalStore, v2Home: string): void {
  for (const { endpoint, keys } of readJson<V2PushSubscription[]>(join(v2Home, 'push-subscriptions.json'), [])) {
    store.pushSubscriptions.save({ endpoint, p256dh: keys.p256dh, auth: keys.auth });
  }
}

/** v2's own tools when its settings name none (`DEFAULT_AGENTS` in v2's `src/shared/settings.ts`). */
const V2_DEFAULT_TOOLS: Readonly<Record<string, LaunchConfig>> = {
  'Claude Code': { command: 'npx', args: ['@agentclientprotocol/claude-agent-acp@0.113.0'], env: {} },
  Antigravity: { command: 'agy', args: ['acp'], env: {} },
};

const MAX_ID = 64;

/** A v2 display name (a tool's or a custom agent's) as a slug: lower-cased, every other character a dash, at most 64 long. */
const slugOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, MAX_ID);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

/** A hand-edited v2 tool entry as a launch, when it has the shape of one: a command, string arguments, string values. */
function launchOf(entry: unknown): LaunchConfig | undefined {
  if (!isRecord(entry)) return undefined;
  const { command, args = [], env = {} } = entry;
  if (typeof command !== 'string' || !isStrings(args) || !isRecord(env)) return undefined;
  return Object.values(env).every((value) => typeof value === 'string') ? { command, args, env: env as Record<string, string> } : undefined;
}

/** Which field keeps `entry` from having the shape of a launch. */
function shapeProblems(entry: unknown): string[] {
  if (!isRecord(entry)) return ['the entry is not an object'];
  const { command, args = [], env = {} } = entry;
  return [
    ...(typeof command === 'string' ? [] : ['command is not a string']),
    ...(isStrings(args) ? [] : ['args is not a list of strings']),
    ...(isRecord(env) && Object.values(env).every((value) => typeof value === 'string') ? [] : ['env is not a map of string values']),
  ];
}

/**
 * Why v3 would refuse to start `entry` (its shape, then its safety); `[]` when it is a safe launch. The report is plain
 * text and a launch holds credentials, so a problem names the field only: never a value, nor an env name (a hand-edited
 * `NAME=value` key holds the secret itself).
 */
function launchProblems(entry: unknown, launch: LaunchConfig | undefined): string[] {
  if (launch === undefined) return shapeProblems(entry);
  const refusedEnv = Object.keys(launch.env).some((key) => subscriptionSecretKeyProblems(key).length > 0);
  return [...launchConfigProblems({ ...launch, env: {} }), ...(refusedEnv ? ['env has a variable name that is invalid or may not be set'] : [])];
}

/**
 * `launch` without the credentials in its env: a subscription's launch is stored in plain text, which agents can read
 * (`ai_tools`). Each one left out is reported by name, never by value.
 */
function withoutSecretEnv(name: string, launch: LaunchConfig, report: MigrationReport): LaunchConfig {
  const secrets = Object.keys(launch.env).filter(isSecretKey);
  if (secrets.length === 0) return launch;
  report.anomalies.push(`AI tool "${name}": secret environment variables not carried (${secrets.sort().join(', ')}); add them again in Subscriptions`);
  return { ...launch, env: Object.fromEntries(Object.entries(launch.env).filter(([key]) => !isSecretKey(key))) };
}

/** `slug`, or `slug-<n>` with the first `n` that makes it an id no tool (built-in or already carried) has. */
function freeId(slug: string, taken: ReadonlyMap<string, unknown>): string {
  const free = (id: string) => !taken.has(id) && builtInSubscription(id) === undefined;
  if (free(slug)) return slug;
  for (let n = 2; ; n += 1) {
    const id = `${slug.slice(0, MAX_ID - String(n).length - 1)}-${n}`;
    if (free(id)) return id;
  }
}

/**
 * Each AI tool v2 ran (its `agents` setting, or v2's defaults when it set none): a built-in one as its v3 runner with
 * the launch the owner pinned, any other ACP tool under a free slug of its name. A launch v3 would refuse is reported:
 * a built-in tool then keeps v3's own launch, any other is skipped.
 */
function v2Tools(settings: V2Settings, report: MigrationReport): SubscriptionInput[] {
  const configured = isRecord(settings['agents']) ? settings['agents'] : V2_DEFAULT_TOOLS;
  const tools = new Map<string, SubscriptionInput>();
  for (const [name, entry] of Object.entries(configured)) {
    const launch = launchOf(entry);
    const problems = launchProblems(entry, launch);
    const runner = runnerOf(name);
    const builtIn = runner === undefined ? undefined : builtInSubscription(runner);
    if (builtIn !== undefined) {
      if (problems.length > 0) report.anomalies.push(`AI tool "${name}" keeps v3's own launch: ${problems.join('; ')}`);
      tools.set(builtIn.id, launch === undefined || problems.length > 0 ? builtIn : { ...builtIn, launch: withoutSecretEnv(name, launch, report) });
    } else if (launch === undefined || problems.length > 0) {
      report.anomalies.push(`AI tool "${name}" skipped: ${problems.join('; ')}`);
    } else {
      const id = freeId(slugOf(name) || 'acp', tools);
      tools.set(id, { id, label: name.trim() || id, providerKey: 'acp', launch: withoutSecretEnv(name, launch, report) });
    }
  }
  return [...tools.values()];
}

interface UsageRow {
  runner_kind: string;
  label: string;
  used_percent: number;
  resets_at: number | null;
  status: string | null;
  updated_at: number;
}

/**
 * Each runner's freshest reading of every v2 window: v2 kept a copy in its global store and in every project's. The
 * windows become the child quota windows of the runner's subscription (added as the built-in tool when v2 configured
 * none); `"<Scope> · <Window>"` labels give their scope. Rows of a runner v3 does not have are skipped and reported.
 */
function saveFreshestUsage(store: GlobalStore, db: DatabaseSync, v2Home: string, projects: readonly V2Project[], report: MigrationReport): void {
  const stores = [join(v2Home, 'global', 'relay.db'), ...projects.map((project) => v2ProjectStore(v2Home, project.id))].filter(existsSync);
  const freshest = new Map<string, UsageRow & { runner: string }>();
  for (const path of stores) {
    for (const row of readUsage(db, path)) {
      const runner = runnerOf(row.runner_kind);
      if (runner === undefined) {
        report.anomalies.push(`usage limit "${row.label}" of unknown runner "${row.runner_kind}" skipped`);
        continue;
      }
      const label = row.label.trim() || 'Usage';
      const key = `${runner}:${label}`;
      if ((freshest.get(key)?.updated_at ?? -1) < row.updated_at) freshest.set(key, { ...row, label, runner });
    }
  }
  const rows = [...freshest.values()].sort((a, b) => a.label.localeCompare(b.label));
  for (const [runner, windows] of groupBy(rows, (row) => row.runner)) {
    if (!store.subscriptions.get(runner)) store.subscriptions.save(builtInSubscription(runner)!);
    // every window carries the time v2 last read it, so the write's own time is never used
    store.subscriptions.replaceQuotaWindows(runner, windows.map(windowOf), 0, true);
  }
}

const SCOPE_MARK = ' · ';

/** A v2 reading (its label already trimmed) as a window, with its own scope, status and reading time. */
function windowOf({ label, used_percent, resets_at, status, updated_at }: UsageRow): QuotaWindowInput {
  const mark = label.indexOf(SCOPE_MARK);
  const scope = mark > 0 ? label.slice(0, mark) : null;
  return { id: label, label, scope, usedPercent: used_percent, resetsAt: resets_at || null, status, polledAt: updated_at };
}

function readUsage(db: DatabaseSync, store: string): UsageRow[] {
  attachReadOnly(db, store, 'v2');
  try {
    const has = db.prepare("SELECT 1 FROM v2.sqlite_master WHERE type = 'table' AND name = 'usage_limits'").get();
    if (!has) return [];
    return db.prepare('SELECT runner_kind, label, used_percent, resets_at, status, updated_at FROM v2.usage_limits').all() as unknown as UsageRow[];
  } finally {
    db.exec('DETACH DATABASE v2');
  }
}
