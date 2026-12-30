import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { ExternalLinksStore } from './external-links';
import { migratedProjectDb, seedProject } from './fixture';

const link = { provider: 'github', scopeId: 'o/r', kind: 'issue', remoteId: '7', externalKey: 'o/r#7', url: 'https://github.com/o/r/issues/7', titleCache: 'Bug' } as const;

test('links are found by owner, remote identity and snapshot path; cache updates, removal and cascade work', () => {
  const db = migratedProjectDb();
  seedProject(db);
  const store = new ExternalLinksStore(plainConnection(db), () => 5);
  store.insert({ ...link, id: 'a', sliceId: 's1', recordPath: 'reports/external_a.md' });
  store.insert({ ...link, id: 'b', milestoneId: 'm1' });
  expect(store.bySlice('s1').map((l) => l.id)).toEqual(['a']);
  expect(store.byMilestone('m1')).toMatchObject([{ id: 'b', metaJson: '{}', statusCache: null, updatedAt: 5 }]);
  expect(store.byRemote('github', 'o/r', 'issue', '7').map((l) => l.id)).toEqual(['a', 'b']);
  expect(store.byRecordPath('reports/external_a.md')?.id).toBe('a');
  expect(store.linkedRecordPaths()).toEqual(['reports/external_a.md']);
  expect(store.updateCache('a', { titleCache: 'Bug!', statusCache: 'closed' })).toBe(true);
  expect(store.get('a')).toMatchObject({ titleCache: 'Bug!', statusCache: 'closed' });
  expect(store.remove('b')).toBe(true);
  expect(store.remove('b')).toBe(false);
  db.exec("INSERT INTO slices (id, milestone_id, title, position, created_at, updated_at) VALUES ('s9', 'm1', 'Gone', 9, 1, 1)");
  store.insert({ ...link, id: 'c', sliceId: 's9' });
  db.exec("DELETE FROM slices WHERE id = 's9'");
  expect(store.get('c')).toBeUndefined();
});

test('Work Source and GitHub settings default and persist', () => {
  const store = new ExternalLinksStore(plainConnection(migratedProjectDb()), () => 1);
  expect(store.readWorkSource()).toBe('local');
  expect(store.readGithub()).toEqual({ prAlerts: true, issueFilterJson: '{}' });
  store.writeWorkSource('github');
  store.writeGithub({ prAlerts: false, issueFilterJson: '{"labels":["bug"]}' });
  expect(store.readWorkSource()).toBe('github');
  expect(store.readGithub()).toEqual({ prAlerts: false, issueFilterJson: '{"labels":["bug"]}' });
});
