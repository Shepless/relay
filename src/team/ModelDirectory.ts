import * as vscode from 'vscode';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';

import { buildCatalog, CatalogEntry, ModelOption } from '../chat/ModelCatalog';

/** What one runner (a `relay.agents` entry) offers, as its sessions report it. */
interface RunnerModels {
  models: ModelOption[];
  /** Values of its effort option (`thought_level`), without "default". */
  efforts: string[];
}

/** A model in Relay's model picker. */
export interface DirectoryEntry extends CatalogEntry {
  /** Language model id: `<runner>::<model value>`. */
  lmId: string;
  runner: string;
  /** The runner's own model value (what is sent to the agent). */
  value: string;
  /** Newest version of its family; older ones go under "Other Models". */
  latest: boolean;
  efforts: string[];
}

const STORE_KEY = 'relay.modelDirectory.v1';
const SEP = '::';

/** A runner's options → its models and efforts. */
export function runnerModelsFrom(options: SessionConfigOption[]): RunnerModels | undefined {
  const values = (category: string) => {
    const opt = options.find(o => o.category === category && o.type === 'select');
    if (!opt || opt.type !== 'select') { return undefined; }
    return opt.options.flatMap(o => ('group' in o ? o.options : [o]));
  };
  const models = values('model');
  if (!models?.length) { return undefined; }
  return {
    models: models.map(m => ({ id: m.value, name: m.name, description: m.description ?? undefined })),
    efforts: (values('thought_level') ?? []).map(e => e.value).filter(v => v !== 'default'),
  };
}

function versionKey(v: string): number[] | undefined {
  return /^\d+(\.\d+)*B?$/i.test(v) ? v.replace(/B$/i, '').split('.').map(Number) : undefined;
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) { return (a[i] ?? 0) > (b[i] ?? 0); }
  }
  return false;
}

/**
 * Every model the configured runners offer, each listed once: when two
 * runners offer the same model (Opus 5.5 through Claude Code and through
 * Antigravity), the runner whose models are mostly from that provider serves it.
 * Lists are cached in global state, so the picker is full before any agent starts.
 */
export class ModelDirectory implements vscode.Disposable {
  private readonly runners = new Map<string, RunnerModels>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly state: vscode.Memento) {
    const saved = state.get<Record<string, RunnerModels>>(STORE_KEY) ?? {};
    for (const [runner, models] of Object.entries(saved)) { this.runners.set(runner, models); }
  }

  has(runner: string): boolean {
    return this.runners.has(runner);
  }

  /** A runner's effort levels (its `thought_level` values). */
  effortsOf(runner: string): string[] {
    return this.runners.get(runner)?.efforts ?? [];
  }

  /** Every model a runner offers (not deduplicated against other runners). */
  catalogOf(runner: string): CatalogEntry[] {
    const rm = this.runners.get(runner);
    return rm ? buildCatalog(rm.models) : [];
  }

  /** Record what a runner's session reported; fires a change when it differs. */
  record(runner: string, options: SessionConfigOption[]): void {
    const models = runnerModelsFrom(options);
    if (!models) { return; }
    if (JSON.stringify(this.runners.get(runner)) === JSON.stringify(models)) { return; }
    this.runners.set(runner, models);
    void this.state.update(STORE_KEY, Object.fromEntries(this.runners));
    this.changed.fire();
  }

  /** Forget runners that are no longer configured. */
  retain(runners: string[]): void {
    let dropped = false;
    for (const r of [...this.runners.keys()]) { if (!runners.includes(r)) { this.runners.delete(r); dropped = true; } }
    if (dropped) { void this.state.update(STORE_KEY, Object.fromEntries(this.runners)); this.changed.fire(); }
  }

  /** The picker's models, deduplicated, newest of each family marked. */
  entries(): DirectoryEntry[] {
    const all: DirectoryEntry[] = [];
    const mainProvider = new Map<string, string>();
    for (const [runner, rm] of this.runners) {
      const catalog = buildCatalog(rm.models);
      const counts = new Map<string, number>();
      catalog.forEach(e => counts.set(e.provider, (counts.get(e.provider) ?? 0) + 1));
      mainProvider.set(runner, [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '');
      for (const e of catalog) {
        if (e.id === 'default') { continue; } // the runner's own pick; the agent file says which model
        all.push({ ...e, lmId: `${runner}${SEP}${e.id}`, runner, value: e.id, latest: false, efforts: rm.efforts });
      }
    }
    // One entry per provider / family / version, preferring the provider's own runner
    const byKey = new Map<string, DirectoryEntry>();
    for (const e of all) {
      const key = `${e.provider}|${e.family}|${e.version}`;
      const prev = byKey.get(key);
      if (!prev || (mainProvider.get(prev.runner) !== e.provider && mainProvider.get(e.runner) === e.provider)) { byKey.set(key, e); }
    }
    const entries = [...byKey.values()];
    // Newest numbered version per family; unnumbered ones always stay in the main list
    for (const e of entries) {
      const mine = versionKey(e.version);
      e.latest = !mine || !entries.some(o => o !== e && o.provider === e.provider && o.family === e.family
        && versionKey(o.version) && newer(versionKey(o.version)!, mine));
    }
    const providerOrder = ['Anthropic', 'Google', 'OpenAI'];
    const rank = (p: string) => (providerOrder.indexOf(p) + 1) || providerOrder.length + 1;
    return entries.sort((a, b) => rank(a.provider) - rank(b.provider) || a.family.localeCompare(b.family)
      || (versionKey(b.version) && versionKey(a.version) ? (newer(versionKey(b.version)!, versionKey(a.version)!) ? 1 : -1) : 0));
  }

  /**
   * The picker entry for an agent's model (its runner and model value), when listed:
   * its own runner's entry, else the entry for the same provider / family / version.
   */
  entryFor(runner: string, value: string | undefined): DirectoryEntry | undefined {
    if (!value) { return undefined; }
    const entries = this.entries();
    const own = entries.find(e => e.runner === runner && e.value.toLowerCase() === value.toLowerCase());
    if (own) { return own; }
    const rm = this.runners.get(runner);
    const mine = rm ? buildCatalog(rm.models).find(e => e.id.toLowerCase() === value.toLowerCase()) : undefined;
    return mine ? entries.find(e => e.provider === mine.provider && e.family === mine.family && e.version === mine.version) : undefined;
  }

  /**
   * Which runner and model value serve a picked model for an agent on `agentRunner`:
   * the agent's own runner when it offers the same model, else the entry's runner.
   */
  resolve(lmId: string, agentRunner: string): { runner: string; value: string; entry: DirectoryEntry } | undefined {
    const entry = this.entries().find(e => e.lmId === lmId);
    if (!entry) { return undefined; }
    const rm = this.runners.get(agentRunner);
    const same = rm ? buildCatalog(rm.models).find(e => e.provider === entry.provider && e.family === entry.family && e.version === entry.version) : undefined;
    return same ? { runner: agentRunner, value: same.id, entry } : { runner: entry.runner, value: entry.value, entry };
  }

  dispose(): void {
    this.changed.dispose();
  }
}
