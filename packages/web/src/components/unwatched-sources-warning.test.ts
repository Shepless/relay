import { expect, test } from 'vitest';
import { unwatchedSourcesWarning } from './unwatched-sources-warning';

test('names the image and copied paths, counting only those beyond the first three', () => {
  expect(unwatchedSourcesWarning('Updater', ['backend/app/db/readiness.py'])).toBe(
    "Updater copies backend/app/db/readiness.py, which isn't in its rebuild paths, so a change to it won't rebuild this image.",
  );
  expect(unwatchedSourcesWarning('Worker', ['app.py', 'db.py', 'jobs.py', 'queue.py', 'tasks.py'])).not.toContain('Worker copies app.py, db.py, jobs.py, queue.py');
  expect(unwatchedSourcesWarning('Worker', ['app.py', 'db.py', 'jobs.py', 'queue.py', 'tasks.py'])).toBe(
    "Worker copies app.py, db.py, jobs.py and 2 more, which aren't in its rebuild paths, so a change to any of them won't rebuild this image.",
  );
});
