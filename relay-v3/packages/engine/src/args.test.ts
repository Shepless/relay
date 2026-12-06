import { expect, test } from 'vitest';
import { parseEngineArgs } from './index';

test('the engine takes its project folder from --project-dir and refuses to start without one', () => {
  expect(parseEngineArgs(['--project-dir', '/p/a'])).toEqual({ projectDir: '/p/a' });
  expect(() => parseEngineArgs([])).toThrow(/--project-dir/);
  expect(() => parseEngineArgs(['--project-dir', '--other'])).toThrow(/--project-dir/);
});
