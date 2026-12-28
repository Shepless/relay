// The central policy test for the Work Source split: provider knowledge lives only in the catalog, the composition root and
// the adapters, and a brand-new source plugs in by registering a factory, with no change to the core.
import type { Brief, Detail, Key, WorkResult, WorkSourceAdapter } from '@relay-v3/contract';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, test } from 'vitest';
import { WorkService } from './work';

const PACKAGES = join(__dirname, '..', '..', '..');
/** The only files that may name a provider: its catalog entry, the default binding, the wiring, and the adapter folder itself. */
const ALLOWED = ['contract/src/integrations.ts', 'contract/src/tool-schemas.ts', 'engine/src/integrations/registry.ts', 'engine/src/main.ts', 'engine/src/sources/'];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'dist' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test('no provider key or adapter import appears outside the catalog, the wiring and the adapters', () => {
  const leaks = sources(PACKAGES)
    .map((file) => relative(PACKAGES, file))
    .filter((file) => !ALLOWED.some((allowed) => file.startsWith(allowed)))
    .filter((file) => /relay-local|sources\/local-work|LocalWorkSource/.test(readFileSync(join(PACKAGES, file), 'utf8')));
  expect(leaks).toEqual([]);
});

/** A fourth source written only against the contract. */
class FixtureSource implements WorkSourceAdapter {
  readonly capabilities = { edit: true } as const;
  private detail: Detail = { row: { key: { source: 'fourth', namespace: 'b', remoteId: 'F-1' }, title: 'First', open: true, progress: 'not_started', updatedAt: null }, body: 'text', rev: '1' };
  async list() {
    return { ok: true, value: { rows: [this.detail.row], next: null } } as const;
  }
  async read(key: Key): Promise<WorkResult<Detail>> {
    return key.remoteId === 'F-1' ? { ok: true, value: this.detail } : { ok: false, fault: { code: 'not_found', message: 'gone' } };
  }
  async edit(_key: Key, brief: Brief): Promise<WorkResult<Detail>> {
    this.detail = { row: { ...this.detail.row, title: brief.title }, body: brief.body, rev: String(Number(brief.rev) + 1) };
    return { ok: true, value: this.detail };
  }
}

test('a fourth source works through the unchanged service once it is registered', async () => {
  const service = new WorkService({ areaBinding: () => ({ integrationKey: 'fourth', connectionId: null, source: 'saved' }) }, { fourth: () => new FixtureSource() });
  const key: Key = { source: 'fourth', namespace: 'b', remoteId: 'F-1' };
  expect(service.capabilities()).toEqual({ ok: true, value: { edit: true } });
  expect(await service.list({ cursor: null, limit: 10 })).toMatchObject({ ok: true, value: { rows: [{ key }], next: null } });
  expect(await service.edit(key, { title: 'Renamed', body: 'new', rev: '1' })).toMatchObject({ ok: true, value: { row: { title: 'Renamed' }, rev: '2' } });
  const unbound = new WorkService({ areaBinding: () => ({ integrationKey: 'fourth', connectionId: null, source: 'saved' }) }, {});
  expect(await unbound.list({ cursor: null, limit: 1 })).toMatchObject({ ok: false, fault: { code: 'unsupported' } });
});
