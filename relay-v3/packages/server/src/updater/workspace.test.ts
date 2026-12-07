import { join } from 'node:path';
import { openGlobalStore } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { scratch } from './fixture';
import { globalDbProjects } from './workspace';

test("the sidecar reads a project's checkout from a real global.db as the storage package writes it", () => {
  const globalDb = join(scratch(), 'global.db');
  const projects = globalDbProjects(globalDb);
  expect(projects('p-a')).toBeNull();

  const { conn, store } = openGlobalStore(globalDb);
  store.projects.add({ id: 'p-a', name: 'Alpha', path: '/w/alpha', position: 1 });

  expect(projects('p-a')).toBe('/w/alpha');
  expect(projects('p-b')).toBeNull();
  conn.db.close();
});
