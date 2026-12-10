import { expect, test } from 'vitest';
import { parseEngineArgs } from './index';

test('the engine takes its project folder from --project-dir, its repository from --repo-dir (else the project folder), and refuses to start without one', () => {
  expect(parseEngineArgs(['--project-dir', '/p/a'])).toEqual({ projectDir: '/p/a', repoDir: '/p/a' });
  expect(parseEngineArgs(['--repo-dir', '/src/a', '--project-dir', '/p/a'])).toEqual({ projectDir: '/p/a', repoDir: '/src/a' });
  expect(() => parseEngineArgs([])).toThrow(/--project-dir/);
  expect(() => parseEngineArgs(['--project-dir', '--other'])).toThrow(/--project-dir/);
  expect(() => parseEngineArgs(['--project-dir', '/p/a', '--repo-dir'])).toThrow(/--repo-dir/);
});
