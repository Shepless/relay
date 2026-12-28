// The central policy test for the Work Source split: provider knowledge lives only in the catalog, the composition root,
// storage and the adapters, and a brand-new source plugs in by registering a factory, with no change to the core.
import { integrationsForArea, RPC_CATALOG, type Brief, type Detail, type Key, type WorkResult, type WorkSourceAdapter } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';
import { PipelineCoordinator, type CoordinatorOptions } from '../pipeline/coordinator';
import { workflow } from '../pipeline/fixture';
import type { ToolCaller } from '../tools/server';
import { workTools } from '../tools/work-tools';
import { planSource, quickTasksSource } from '../views/plan';
import type { Snapshots } from '../views/session';
import { workHandlers } from './handlers';
import { WorkStarter } from './start';
import { WorkService } from './work';

const PACKAGES = join(__dirname, '..', '..', '..');
/**
 * The only files that may name a provider or reach its adapter: the catalog and Lead's schema text, the default binding,
 * the wiring, the Relay Local adapter, and the storage that keeps Local items (its module, barrel and migrations).
 */
const ALLOWED = [
  'contract/src/integrations.ts', 'contract/src/tool-schemas.ts', 'engine/src/integrations/registry.ts', 'engine/src/main.ts',
  'engine/src/sources/local-work.ts', 'storage/src/project/local-items.ts', 'storage/src/index.ts', 'storage/src/migrations/',
];
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Every Work provider's key, from the catalog, plus the Local adapter's module, class and storage. */
const PROVIDER = new RegExp(
  [...integrationsForArea('work').map((integration) => escape(integration.key)), String.raw`\blocal-work\b`, 'LocalWorkSource', String.raw`local[-_]items`, String.raw`LocalItems?\b`].join('|'),
);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'dist' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test('no provider key, adapter import or Local storage appears outside the catalog, the wiring, storage and the adapters', () => {
  expect(integrationsForArea('work').length).toBeGreaterThan(0);
  const leaks = sources(PACKAGES)
    .filter((file) => !ALLOWED.some((allowed) => relative(PACKAGES, file).replaceAll('\\', '/').startsWith(allowed)))
    .filter((file) => PROVIDER.test(readFileSync(file, 'utf8')))
    .map((file) => relative(PACKAGES, file).replaceAll('\\', '/'));
  expect(leaks).toEqual([]);
});

const KEY: Key = { source: 'fourth', namespace: 'board', remoteId: 'F-1' };

/** A fourth source written only against the contract, keeping its one item in memory. */
class FixtureSource implements WorkSourceAdapter {
  readonly capabilities = { edit: true } as const;
  private detail: Detail = { row: { key: KEY, title: 'First', open: true, progress: 'not_started', updatedAt: null }, body: 'text', rev: '1' };
  async list() {
    return { ok: true, value: { rows: [this.detail.row], next: null } } as const;
  }
  async read(key: Key): Promise<WorkResult<Detail>> {
    return key.remoteId === KEY.remoteId ? { ok: true, value: this.detail } : { ok: false, fault: { code: 'not_found', message: 'gone' } };
  }
  async edit(_key: Key, brief: Brief): Promise<WorkResult<Detail>> {
    this.detail = { row: { ...this.detail.row, title: brief.title }, body: brief.body, rev: String(Number(brief.rev) + 1) };
    return { ok: true, value: this.detail };
  }
}

test('a fourth source works end to end through the unchanged procedures, Lead tool, starter and views once it is registered', async () => {
  const conn = openProjectDatabase(':memory:', () => 1);
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: { on: () => undefined, resume: () => undefined }, worktrees: { removeForRun: async () => undefined }, settled: async () => undefined,
    snapshots: () => ({ workflows: { workflows: [workflow('quick')], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const fourth = new FixtureSource();
  const binding = { areaBinding: () => ({ integrationKey: 'fourth', connectionId: null, source: 'saved' as const }) };
  const handlers = workHandlers(new WorkService(binding, { fourth: () => fourth }), new WorkStarter(conn, pipeline, () => null, () => 5));
  const lead = workTools(handlers).work as Record<string, (args: Record<string, unknown>, caller: ToolCaller) => unknown>;
  const get = async (args: Record<string, unknown>) => RPC_CATALOG['work.get'].output.parse(await lead[String(args.action)]!(args, undefined as never));
  const act = async (args: Record<string, unknown>) => RPC_CATALOG['work.act'].output.parse(await lead[String(args.action)]!(args, undefined as never));

  expect(await get({ action: 'list' })).toMatchObject({ op: 'list', canEdit: true, rows: [{ key: KEY }], next: null });
  expect(await act({ action: 'edit', ...KEY, title: 'Renamed', body: 'new', rev: '1' })).toMatchObject({ op: 'saved', detail: { rev: '2' } });
  // the one registered instance keeps the edit, so a later read sees it
  expect(await get({ action: 'read', ...KEY })).toMatchObject({ op: 'read', detail: { row: { title: 'Renamed' }, body: 'new', rev: '2' } });

  const plan = '## Outcome\nDone.\nSimpler because: reuses a path.\n## Acceptance\n- [ ] Done (proof: tests | id: done)';
  expect(await act({ action: 'quick', ...KEY, requestId: 'q1', intent: 'Fix it' })).toMatchObject({ op: 'started', started: { kind: 'quick', repeated: false } });
  expect(await act({ action: 'plan', ...KEY, requestId: 'p1', milestoneTitle: 'Rework', slices: [{ key: 'a', title: 'A', plan, deps: [] }] }))
    .toMatchObject({ op: 'started', started: { kind: 'plan', repeated: false } });
  expect(planSource(conn).load().milestones.map((milestone) => milestone.ticket)).toEqual([KEY]);
  expect(quickTasksSource(conn).load().tasks.map((task) => task.ticket)).toEqual([KEY]);

  const unbound = workHandlers(new WorkService(binding, {}), new WorkStarter(conn, pipeline, () => null));
  expect(await unbound['work.get']({ op: 'list' })).toMatchObject({ op: 'fault', fault: { code: 'unsupported' } });
});
