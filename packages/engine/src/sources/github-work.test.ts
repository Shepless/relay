import { readFileSync } from 'node:fs';
import { insertWorkLink, openProjectDatabase } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { GithubActions } from '../external/github-actions';
import { WorkService } from './work';

const search = readFileSync(new URL('../../../contract/src/fixtures/github/issue-search.json', import.meta.url), 'utf8');

test('GitHub Work pages use origin keys and refuse foreign items and writes', async ({ onTestFinished }) => {
  const conn = openProjectDatabase(':memory:', () => 1);
  onTestFinished(() => conn.db.close());
  const reply = JSON.parse(search) as { data: { search: { nodes: { id: string; state: string }[] } } };
  const unexpected = (): never => { throw new Error('Browsing must not start work'); };
  const github = new GithubActions({
    conn, repoDir: '', recordsDir: '', projectId: 'p', now: () => 1, mainBranch: () => 'main',
    run: async (command) => ({ ok: true, stdout: command === 'git' ? 'git@github.com:cli/cli.git\n' : JSON.stringify(reply) }),
    starter: { start: unexpected, startPair: unexpected }, chats: { open: unexpected },
    kick: unexpected, fetchBranch: unexpected, pulls: unexpected,
  });
  const service = new WorkService({
    areaBinding: () => ({ integrationKey: 'github', connectionId: null, source: 'saved' }),
  }, { github: () => github.work });
  const key = { source: 'github', namespace: 'cli/cli', remoteId: 'I_kwDODKw3uc60MdXz' };
  expect(await service.list({ cursor: null, limit: 4 })).toMatchObject({
    ok: true, value: { rows: [{ key, open: true, progress: 'not_started' }, {}], next: 'Y3Vyc29yOjQ=' },
  });
  const closed = reply.data.search.nodes[3]!;
  closed.state = 'CLOSED';
  conn.transaction(() => {
    conn.db.exec(`INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES
      ('s1', 'Finished', 1, 'completed', 1, 1), ('s2', 'Running', 2, 'active', 1, 1)`);
    const attach = (remoteId: string, sliceId: string) => insertWorkLink(conn, {
      ...key, remoteId, id: sliceId, kind: 'quick', requestId: sliceId, requestDigest: '', owner: { sliceId },
    }, 1);
    attach(key.remoteId, 's1');
    attach(closed.id, 's2');
  });
  expect(await service.list({ cursor: null, limit: 4 })).toMatchObject({
    ok: true, value: { rows: [{ key, open: true, progress: 'done' }, { open: false, progress: 'in_progress' }] },
  });
  for (const foreign of [{ ...key, namespace: 'other/repo' }, { ...key, source: 'other' }]) {
    expect(await service.read(foreign)).toMatchObject({ ok: false, fault: { code: 'not_found' } });
  }
  expect(await service.edit(key, { title: 'Edit', body: '', rev: '1' })).toMatchObject({ ok: false, fault: { code: 'unsupported' } });
});
