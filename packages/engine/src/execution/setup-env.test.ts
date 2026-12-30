import { delimiter, join } from 'node:path';
import { expect, test } from 'vitest';
import { setupEnv } from './setup-env';

const tools = { dir: '/tools/k', path: ['bin', 'sub/bin'] };

test('checks and AI tools get the tools folder and PATH, never the workspace or main checkout', () => {
  expect(setupEnv({ tools, inheritedPath: '/usr/bin' })).toEqual({
    TOOLS_DIR: '/tools/k',
    PATH: [join('/tools/k', 'bin'), join('/tools/k', 'sub/bin'), '/usr/bin'].join(delimiter),
  });
});

test('workspace setup also gets WORKSPACE_PATH, and PROJECT_ROOT only on this computer', () => {
  expect(setupEnv({ tools: null, inheritedPath: '/usr/bin', workspace: { path: '/w', projectRoot: '/p' } })).toEqual({ WORKSPACE_PATH: '/w', PROJECT_ROOT: '/p' });
  expect(setupEnv({ tools: null, inheritedPath: undefined, workspace: { path: '/w' } })).toEqual({ WORKSPACE_PATH: '/w' });
});
