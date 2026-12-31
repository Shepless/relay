// The central policy test for the Work Source split: provider knowledge lives only in the catalog, the composition root,
// storage and the adapters, and a brand-new source plugs in by registering a factory, with no change to the core.
import { INTEGRATION_CATALOG, integrationsForArea, type IntegrationModule, RPC_CATALOG, type Brief, type Detail, type Key, type WorkResult, type WorkSourceAdapter } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';
import { DEPLOYMENT_HANDLERS, ProjectIntegrationsStore } from '../integrations/registry';
import { PipelineCoordinator, type CoordinatorOptions } from '../pipeline/coordinator';
import { workflow } from '../pipeline/fixture';
import type { ToolCaller } from '../tools/server';
import { workTools } from '../tools/work-tools';
import { planSource, quickTasksSource } from '../views/plan';
import type { Snapshots } from '../views/session';
import { workHandlers } from './handlers';
import { LocalWorkSource } from './local-work';
import { WorkStarter } from './start';
import { WorkService } from './work';

const PACKAGES = join(__dirname, '..', '..', '..');
const ADAPTER_IMPORTS = {
  'engine/src/sources/local-work.ts': 'engine/src/main.ts',
  'storage/src/project/local-items.ts': 'storage/src/index.ts',
};
const adapters = Object.keys(ADAPTER_IMPORTS);
const adapterNames = adapters.map((path) => basename(path, '.ts'));
const ALLOWED = new Set([
  'contract/src/integrations.ts', 'contract/src/tool-schemas.ts', 'engine/src/integrations/registry.ts',
  ...adapters, ...Object.values(ADAPTER_IMPORTS),
]);
const packagePath = (file: string) => relative(PACKAGES, file).replaceAll('\\', '/');

// Shared service names are legitimate outside Work. Guard their adapter imports instead.
const workOnly = integrationsForArea('work').filter(({ modules }) => modules.every(({ area }) => area === 'work'));

function adapterImports(file: string, code: string): string[] {
  if (!adapterNames.some((name) => code.includes(name))) return [];
  return ts.preProcessFile(code, true, true).importedFiles.flatMap(({ fileName }) => {
    const target = ts.resolveModuleName(fileName, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
    const path = target && packagePath(target.resolvedFileName);
    return path && adapters.includes(path) ? [path] : [];
  });
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'dist' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test('Work adapters stay behind the registry and engine factories cover the declared capabilities', async ({ onTestFinished }) => {
  const imports: string[][] = [];
  const leaks: string[] = [];
  for (const file of sources(PACKAGES)) {
    const path = packagePath(file);
    if (path.startsWith('storage/src/migrations/')) continue;
    const code = readFileSync(file, 'utf8');
    for (const adapter of adapterImports(file, code)) imports.push([adapter, path]);
    if (!ALLOWED.has(path) && (/LocalWorkSource|local_items|LocalItems?\b/.test(code) || workOnly.some(({ key }) => code.includes(key)))) leaks.push(path);
  }
  expect(imports.sort()).toEqual(Object.entries(ADAPTER_IMPORTS).sort());
  expect(leaks).toEqual([]);

  const providers = (capability: IntegrationModule['direct'][number]) => INTEGRATION_CATALOG
    .filter(({ modules }) => modules.some(({ home, direct }) => home === 'engine' && direct.includes(capability)))
    .map(({ key }) => key);
  expect(providers('deploy.publish')).toEqual(Object.keys(DEPLOYMENT_HANDLERS));
  const conn = openProjectDatabase(':memory:', () => 1);
  onTestFinished(() => conn.db.close());
  const factories = { 'relay-local': () => new LocalWorkSource(conn, () => 1) };
  for (const capability of ['work.list', 'work.read', 'work.create', 'work.edit', 'work.start'] as const) {
    expect(providers(capability)).toEqual(Object.keys(factories));
  }
  const bindings = new ProjectIntegrationsStore(conn);
  const service = new WorkService(bindings, factories);
  const { integrationKey } = bindings.areaBinding('work');
  const saved = await service.create({ title: 'Local', body: '' });
  expect(saved).toMatchObject({ ok: true, value: { row: { key: { source: integrationKey } } } });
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

test('a fourth source works end to end through the unchanged procedures, Lead tool, starter and views once it is registered', async ({ onTestFinished }) => {
  const conn = openProjectDatabase(':memory:', () => 1);
  onTestFinished(() => conn.db.close());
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
