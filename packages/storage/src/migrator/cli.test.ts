// The built `relay-migrate-v2-to-v3` program (`dist/`, made by `npm run build` before the tests in `npm run check`),
// run as the owner runs it: its exit codes, its JSON report on stdout and its errors on stderr.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMigratorArgs } from './cli-args';
import type { MigrationReport } from './report';
import { snapshot, writeV2Home } from './fixture';

const PROGRAM = join(dirname(fileURLToPath(import.meta.url)), '../../../../dist/relay-migrate-v2-to-v3.mjs');
const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'relay-migrate-cli-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const run = (...args: string[]) => spawnSync(process.execPath, [PROGRAM, ...args], { encoding: 'utf8' });

describe('relay-migrate-v2-to-v3', () => {
  it('exits 2 with its usage when not given exactly a v2 home and a v3 home', () => {
    const result = run('only-one');
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/^usage: relay-migrate-v2-to-v3 /);
  });

  it('migrates a v2 home, printing the report as JSON and leaving the v2 home untouched', () => {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    const before = snapshot(v2);
    const result = run(v2, join(root, 'v3'));
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as MigrationReport;
    expect(report.projects.map((project) => project.id)).toEqual(['p1']);
    expect(snapshot(v2)).toEqual(before);
  });

  it('exits 1 and writes nothing when the v2 home is missing or not a folder, or the v3 home is not empty', () => {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    const file = join(root, 'file');
    writeFileSync(file, '');
    const full = join(root, 'full');
    mkdirSync(full);
    writeFileSync(join(full, 'keep'), '');
    for (const [from, to, error] of [[join(root, 'typo'), join(root, 'a'), /is not a folder/], [file, join(root, 'b'), /is not a folder/],
      [v2, full, /is not empty/]] as const) {
      const result = run(from, to);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(error);
      expect(result.stdout).toBe('');
    }
    expect(existsSync(join(root, 'a')) || existsSync(join(root, 'b'))).toBe(false);
    expect(readdirSync(full)).toEqual(['keep']);
  });

  it('--setup-only backfills the set-up of an existing v3 home, printing what it did, and refuses a folder that is not one', () => {
    const root = tempRoot();
    const v2 = writeV2Home(root);
    const v3 = join(root, 'v3');
    expect(run(v2, v3).status).toBe(0);
    writeFileSync(join(v2, 'rules.md'), '# House rules\n');
    const before = snapshot(v2);

    const result = run('--setup-only', v2, v3);
    expect(result.stderr).not.toContain('relay-migrate-v2-to-v3:');
    expect(result.status).toBe(0);
    expect((JSON.parse(result.stdout) as { app: { copied: string[] }; projects: Record<string, unknown> })).toMatchObject({ app: { copied: ['app house rules'] } });
    expect(Object.keys((JSON.parse(result.stdout) as { projects: Record<string, unknown> }).projects)).toEqual(['p1']);
    expect(snapshot(v2)).toEqual(before);

    const refused = run('--setup-only', v2, join(root, 'nowhere'));
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/is not a v3 home/);
  });
});

describe('parseMigratorArgs', () => {
  it.each([[[]], [['only-one']], [['a', 'b', 'c']], [['--setup-only', 'only-one']], [['--nope', 'a', 'b']], [['a', '--nope']]])('refuses %j', (args) => {
    expect(parseMigratorArgs(args)).toBeNull();
  });

  it('reads a v2 and a v3 home, with or without --setup-only', () => {
    expect(parseMigratorArgs(['a', 'b'])).toEqual({ setupOnly: false, v2Home: 'a', v3Home: 'b' });
    expect(parseMigratorArgs(['--setup-only', 'a', 'b'])).toEqual({ setupOnly: true, v2Home: 'a', v3Home: 'b' });
  });
});
