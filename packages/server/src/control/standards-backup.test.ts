import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { backupHostRules } from './standards-backup';

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'standards-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return { home, source: join(home, 'rules.md'), backup: join(home, 'rules.md.bak') };
}

test('host rules retire once to a private byte copy and resume after a complete copy', async () => {
  const { home, source, backup } = fixture();
  const bytes = Buffer.concat([Buffer.alloc(65536, 0xff), Buffer.from('last line\r\n')]);
  writeFileSync(source, bytes);
  await backupHostRules(home);
  expect(existsSync(source)).toBe(false);
  const saved = lstatSync(backup);
  expect(saved.mode & 0o777).toBe(0o600);
  expect(readFileSync(backup).equals(bytes)).toBe(true);

  writeFileSync(source, bytes);
  await backupHostRules(home);
  expect(existsSync(source)).toBe(false);
  await backupHostRules(home);
  expect(lstatSync(backup)).toMatchObject({ ino: saved.ino, ctimeMs: saved.ctimeMs });
});

test.each(['secret-X', 'private-B'])('a collision with %s keeps both files and reports only recovery paths', async (previous) => {
  const { home, source, backup } = fixture();
  writeFileSync(source, 'private-A');
  writeFileSync(backup, previous, { mode: 0o600 });
  const result = expect(backupHostRules(home)).rejects;
  await result.toThrow(backup);
  await result.toThrow(source);
  await result.not.toThrow(/private-A|private-B|secret-X/);
  expect(readFileSync(source, 'utf8')).toBe('private-A');
  expect(readFileSync(backup, 'utf8')).toBe(previous);
});

test.each(['source', 'backup'] as const)('refuses a symbolic link at the %s even with identical bytes', async (side) => {
  const paths = fixture();
  const target = join(paths.home, 'other');
  writeFileSync(target, 'same', { mode: 0o600 });
  if (side === 'backup') writeFileSync(paths.source, 'same');
  symlinkSync(target, paths[side]);
  await expect(backupHostRules(paths.home)).rejects.toThrow(paths.backup);
  expect(lstatSync(paths[side]).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, 'utf8')).toBe('same');
  if (side === 'source') expect(existsSync(paths.backup)).toBe(false);
  else expect(readFileSync(paths.source, 'utf8')).toBe('same');
});
