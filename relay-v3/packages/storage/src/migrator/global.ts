// v2's host-wide configuration (`settings.json`, `agents/*.agent.md`, `projects.json`, `push-subscriptions.json` and
// the `usage_limits` of every v2 store) written into a fresh v3 `global.db` through the GlobalStore's own parts.
import { RPC_CATALOG } from '@relay-v3/contract';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openGlobalStore, type GlobalStore } from '../global/store';
import { assertIntegrity } from './integrity';
import type { MigrationReport } from './report';
import { attachReadOnly, readAgentFiles, readJson, type AgentFile } from './source';
import { builtInWorkflows, readTiers, runnerOf, type V2Settings } from './workflows';

/** A project as v2's `projects.json` lists it. */
export interface V2Project {
  readonly id: string;
  readonly root: string;
  readonly name: string;
}

/** The v2 store of a project, under the v2 home. */
export const v2ProjectStore = (v2Home: string, projectId: string): string => join(v2Home, 'projects', projectId, 'relay.db');

/** The background knowledge-upkeep settings v3 retires: knowledge upkeep is a disabled workflow step now. */
const RETIRED_SETTINGS = [
  'knowledge.checkSources', 'knowledge.deepWhenShareFlagged', 'knowledge.deepPerDay',
  'knowledge.deepBelowUsagePercent', 'knowledge.quickRunsOn', 'knowledge.deepRunsOn',
];
const TIER_SETTING = /^modelTiers\./;

/** Front-matter keys that chose a model; v3 agents name none, so they are stripped and reported. */
const ROUTING_KEYS = ['tier', 'effort', 'model', 'agent', 'runner', 'fallbacks'];

/** The agents v2 shipped (`resources/team-defaults/`); any other agent is the owner's own. */
const SHIPPED_AGENTS = new Set(['Architect', 'Coder', 'Lead', 'Researcher', 'Reviewer', 'Security', 'UIDesigner', 'Writer']);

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
    for (const agent of readAgentFiles(v2Home)) saveAgent(store, agent, report);
    projects.forEach((project, position) => store.projects.add({ id: project.id, name: project.name, path: project.root, position }));
    savePushSubscriptions(store, v2Home);
    saveFreshestUsage(conn.db, v2Home, projects, report);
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

const listOf = (value: string | string[] | undefined): string[] => (Array.isArray(value) ? value : value ? [value] : []);

function saveAgent(store: GlobalStore, { meta, instructions }: AgentFile, report: MigrationReport): void {
  const name = listOf(meta['name'])[0];
  if (!name) {
    report.anomalies.push('an agent file with no name was skipped');
    return;
  }
  const stripped = ROUTING_KEYS.filter((key) => key in meta);
  if (stripped.length > 0) report.strippedAgentKeys[name] = stripped;
  const role = listOf(meta['description'])[0] || name;
  const readOnly = meta['access'] === 'read-only' || meta['read-only'] === 'true';
  store.agents.save({
    name, role, instructions, readOnly,
    tools: listOf(meta['tools']),
    knowledgePacks: listOf(meta['knowledge']),
    custom: !SHIPPED_AGENTS.has(name),
  });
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

interface UsageRow {
  runner_kind: string;
  label: string;
  used_percent: number;
  resets_at: number | null;
  updated_at: number;
}

/**
 * One `usage_limits` row per (runner, label): v2 kept a copy in its global store and in every project's, so the
 * freshest reading wins. Rows of a runner v3 does not have are skipped and reported.
 */
function saveFreshestUsage(db: DatabaseSync, v2Home: string, projects: readonly V2Project[], report: MigrationReport): void {
  const stores = [join(v2Home, 'global', 'relay.db'), ...projects.map((project) => v2ProjectStore(v2Home, project.id))].filter(existsSync);
  const freshest = new Map<string, UsageRow & { runner: string }>();
  for (const store of stores) {
    for (const row of readUsage(db, store)) {
      const runner = runnerOf(row.runner_kind);
      if (runner === undefined) {
        report.anomalies.push(`usage limit "${row.label}" of unknown runner "${row.runner_kind}" skipped`);
        continue;
      }
      const key = `${runner}:${row.label}`;
      if ((freshest.get(key)?.updated_at ?? -1) < row.updated_at) freshest.set(key, { ...row, runner });
    }
  }
  const insert = db.prepare(`INSERT INTO usage_limits (id, runner, label, signed_in, used_percent, resets_at, polled_at)
    VALUES (?, ?, ?, 1, ?, ?, ?)`);
  for (const [id, row] of [...freshest].sort(([a], [b]) => a.localeCompare(b))) {
    insert.run(id, row.runner, row.label, row.used_percent, row.resets_at || null, row.updated_at);
  }
}

function readUsage(db: DatabaseSync, store: string): UsageRow[] {
  attachReadOnly(db, store, 'v2');
  try {
    const has = db.prepare("SELECT 1 FROM v2.sqlite_master WHERE type = 'table' AND name = 'usage_limits'").get();
    if (!has) return [];
    return db.prepare('SELECT runner_kind, label, used_percent, resets_at, updated_at FROM v2.usage_limits').all() as unknown as UsageRow[];
  } finally {
    db.exec('DETACH DATABASE v2');
  }
}
