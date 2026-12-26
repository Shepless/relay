import { expect, test } from 'vitest';
import { migratedGlobalDb, storeAt } from './fixture';

const signIn = { kind: 'sign_in', entityId: 'claude', occurrence: '1' };
const preview = { kind: 'preview_down', entityId: 'p1', occurrence: '7', projectId: 'p1' };

test('triage and sent alerts hold for one occurrence and are forgotten once the alert clears or its project goes', () => {
  const db = migratedGlobalDb();
  const clock = { now: 100 };
  const announced: (readonly [string, string | number])[] = [];
  const store = storeAt(db, clock, announced);
  store.projects.add({ id: 'p1', name: 'p1', path: '/w/p1', position: 0 });
  announced.length = 0;

  store.hostInbox.markAlerted(signIn);
  store.hostInbox.snooze(signIn, 500);
  clock.now = 200;
  store.hostInbox.dismiss(preview);
  expect(store.hostInbox.list()).toEqual([
    { ...signIn, projectId: null, snoozedUntil: 500, dismissedAt: null, alertedAt: 100 },
    { ...preview, snoozedUntil: null, dismissedAt: 200, alertedAt: null },
  ]);
  expect(announced).toContainEqual(['host_inbox_state', 'claude']);

  store.hostInbox.unsnooze(signIn);
  store.hostInbox.restore(preview);
  expect(store.hostInbox.list()).toMatchObject([{ snoozedUntil: null, alertedAt: 100 }, { dismissedAt: null }]);

  // a new occurrence does not inherit what was done with the last one
  store.hostInbox.snooze({ ...signIn, occurrence: '2' }, 900);
  expect(store.hostInbox.list()[0]).toMatchObject({ occurrence: '2', snoozedUntil: 900, alertedAt: null });

  expect(store.hostInbox.retain([{ ...signIn, occurrence: '2' }, preview])).toBe(0);
  expect(store.hostInbox.retain([preview])).toBe(1);
  expect(store.hostInbox.list().map((row) => row.kind)).toEqual(['preview_down']);
  store.projects.remove('p1');
  expect(store.hostInbox.list()).toEqual([]);
  store.hostInbox.dismiss(signIn);
  expect(store.hostInbox.retain([])).toBe(1);
});
