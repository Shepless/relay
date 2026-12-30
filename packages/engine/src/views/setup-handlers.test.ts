import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProjectDatabase } from '@relay-v3/storage';
import { afterEach, expect, test } from 'vitest';
import type { Machine } from '../pipeline/machine-need';
import { setupHandlers } from './setup-handlers';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const machine = (name: string, os: string, ready = true): Machine => ({ name, where: 'worker', os, arch: 'x64', labels: [], ready });

function setup(machines: readonly Machine[]) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-setup-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  return { conn, call: setupHandlers(conn, () => Promise.resolve(machines))['project.setup'] };
}

test('set saves only the fields sent, and clearing machine setup clears its paths and systems with it', async () => {
  const { conn, call } = setup([machine('Linux box', 'linux')]);
  await call({ op: 'set', machine: { command: 'make tools', path: ['bin'], os: ['linux'] }, workspaceCommand: 'npm ci', localFiles: ['.env'] });
  expect(await call({ op: 'set', localFiles: ['.env.local'] })).toMatchObject({
    machine: { command: 'make tools', path: ['bin'], os: ['linux'] }, workspaceCommand: 'npm ci', localFiles: ['.env.local'],
  });
  expect(await call({ op: 'set', machine: null })).toMatchObject({ machine: null, workspaceCommand: 'npm ci', localFiles: ['.env.local'] });
  expect(conn.prepare('SELECT machine_setup_json AS machine FROM project_settings WHERE id = 1').get()).toEqual({ machine: null });
});

test('get lists the ready computers that fit the system requirement, and says why none does', async () => {
  const { call } = setup([machine('Mac', 'darwin'), machine('Offline linux', 'linux', false)]);
  expect(await call({ op: 'get' })).toMatchObject({ machines: [{ name: 'Mac', where: 'worker' }] });
  const none = await call({ op: 'set', machine: { command: 'make', path: [], os: ['linux'] } });
  expect(none.machines).toEqual([]);
  expect(none.problem).toContain('It needs Linux.');
  expect(none.problem).toContain('paired but offline');
});
