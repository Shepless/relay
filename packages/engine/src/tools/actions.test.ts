import { expect, test } from 'vitest';
import { composeTools } from './actions';
import type { ToolCaller } from './server';

const lead: ToolCaller = { role: 'lead', sessionId: 'l', dispatchId: null };

test('a tool\'s actions from several modules are served as one handler, each given its arguments without the action; a doubled tool or action throws', async () => {
  const tools = composeTools(
    { slice: { save: (args) => ({ saved: args }) }, tests_run: () => 'ran' },
    { slice: { remove: (args) => ({ removed: args }) } },
  );
  expect(Object.keys(tools).sort()).toEqual(['slice', 'tests_run']);
  expect(await tools.slice?.({ action: 'remove', sliceId: 's-1' }, lead)).toEqual({ removed: { sliceId: 's-1' } });
  expect(await tools.tests_run?.({ wait: false }, lead)).toBe('ran');
  expect(() => tools.slice?.({ action: 'move' }, lead)).toThrow('slice has no action "move" in this engine: give one of save, remove');

  expect(() => composeTools({ slice: { save: () => 1 } }, { slice: { save: () => 2 } })).toThrow('slice save is served twice');
  expect(() => composeTools({ tests_run: () => 1 }, { tests_run: { now: () => 2 } })).toThrow('tests_run is served twice');
});
