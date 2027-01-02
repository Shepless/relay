import { OwnersStore } from '@relay-v3/storage';
import { renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { commit, sh, tempRepo } from '../git/fixture';
import { testProject } from './fixture';
import { checkGuardrails } from './guard-service';

test('guard-service-entry reports pinned violations and checks the checkout only for the materialized candidate', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  const conn = testProject();
  onTestFinished(cleanup);
  onTestFinished(() => conn.db.close());
  const from = commit(repo, { 'src/db/store': '' });
  const to = commit(repo, { 'client': '\nconnect(db)' });
  const owner = { id: 'db', job: 'Storage', paths: ['src/db/store'], protectedPatterns: ['connect('], pureRoots: [] };
  new OwnersStore(conn).saveApproved(0, from, [owner], new Map([['db', new Map([['connect(', 0]])]]));
  renameSync(join(repo, 'src'), join(repo, 'moved'));
  symlinkSync('moved', join(repo, 'src'));
  const candidate = { from, to, signal: new AbortController().signal, now: () => Date.UTC(2028, 1, 29) };
  const result = await checkGuardrails(conn, repo, { ...candidate, materialized: false });
  expect(result).toMatchObject({
    passed: false, failureKind: 'tests_failed', basis: { from, to, ownerRev: 1, utcDay: '2028-02-29' },
    findings: [{ rule: 'outside', path: 'client', line: 2, pattern: 'connect(', paths: owner.paths }],
    summary: expect.stringMatching(/outside.*client:2.*Storage.*src\/db\/store/),
  });
  expect(await checkGuardrails(conn, repo, { ...candidate, materialized: true })).toMatchObject({
    findings: [{ rule: 'owner', path: 'src/db/store' }, { rule: 'outside' }],
  });
});

test('guard-service-entry refuses incomplete evidence and deadlines but propagates interruption', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  const conn = testProject();
  onTestFinished(cleanup);
  onTestFinished(() => conn.db.close());
  const from = sh(repo, 'rev-parse', 'HEAD');
  const controller = new AbortController();
  const candidate = { from, to: from, signal: controller.signal, materialized: true };
  const incomplete = { passed: false, failureKind: 'did_not_run' };
  expect(await checkGuardrails(conn, repo, { ...candidate, to: 'HEAD' })).toMatchObject(incomplete);
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());
  onTestFinished(() => deadline.mockRestore());
  expect(await checkGuardrails(conn, repo, candidate)).toMatchObject({ ...incomplete, summary: expect.stringContaining('Timed out') });
  const changed = { ...candidate, to: commit(repo, { one: 'first', two: 'second' }) };
  const betweenFiles = vi.spyOn(scheduler, 'yield');
  onTestFinished(() => betweenFiles.mockRestore());
  const elapsed = new AbortController();
  deadline.mockReturnValueOnce(elapsed.signal);
  betweenFiles.mockImplementationOnce(async () => elapsed.abort());
  expect(await checkGuardrails(conn, repo, changed)).toMatchObject({ ...incomplete, summary: expect.stringContaining('Timed out') });

  betweenFiles.mockImplementationOnce(async () => controller.abort(new Error('Stopped during comparison')));
  await expect(checkGuardrails(conn, repo, changed)).rejects.toThrow('Stopped during comparison');

  const setup = new AbortController();
  const pending = checkGuardrails(conn, repo, { ...candidate, signal: setup.signal });
  setup.abort(new Error('Stopped'));
  await expect(pending).rejects.toBe(setup.signal.reason);
});

test('more than 1,024 violations are a normal failure listing the first 1,024 and counting the rest', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  const conn = testProject();
  onTestFinished(cleanup);
  onTestFinished(() => conn.db.close());
  const from = commit(repo, { 'db/store': '' });
  const owner = { id: 'db', job: 'Storage', paths: ['db/'], protectedPatterns: ['connect('], pureRoots: [] };
  new OwnersStore(conn).saveApproved(0, from, [owner], new Map([['db', new Map([['connect(', 0]])]]));
  const to = commit(repo, { client: 'connect(a);\n'.repeat(1_030) });
  const result = await checkGuardrails(conn, repo, { from, to, materialized: true, signal: new AbortController().signal });
  expect(result).toMatchObject({ passed: false, failureKind: 'tests_failed', omitted: 6,
    summary: expect.stringContaining('(+1029 more)') });
  expect('findings' in result && result.findings).toHaveLength(1024);
});
