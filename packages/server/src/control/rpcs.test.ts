import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { globalHandlers, SubscriptionService } from '../index';
import { controlStore, fakeEngines, fakeTools } from './fixture';
import { hostInfoReader } from './rpcs';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function handlers(projectsDir: string | undefined) {
  const store = controlStore({ now: 0 });
  const engines = fakeEngines([]);
  return globalHandlers({ store, engines, subscriptions: new SubscriptionService(store, engines, fakeTools()), projectsDir });
}

test("projects.add 'clone' refuses without a projects folder and rejects a bad URL", async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  await expect(handlers(undefined)['global.projects.add']({ op: 'clone', url: 'https://example.test/o/r.git' })).rejects.toThrow('RELAY_PROJECTS_DIR');
  await expect(handlers(dir)['global.projects.add']({ op: 'clone', url: 'file:///tmp/x' })).rejects.toThrow('must start with');
});

test("projects.add 'clone' registers the cloned repository as a project", async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  const origin = join(dir, 'origin');
  execFileSync('git', ['init', '--quiet', '-b', 'main', origin]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: origin });
  const saved = { ...process.env };
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/o/r.git' });
  try {
    const answer = await handlers(join(dir, 'projects'))['global.projects.add']({ op: 'clone', url: 'https://example.test/o/r.git' });
    expect(answer).toEqual({ projectId: expect.any(String), said: 'Added r' });
  } finally {
    process.env = saved;
  }
});

test('the host view carries projectsDir', async () => {
  const read = hostInfoReader({ updater: { status: async () => null } as never, updateAuth: () => undefined, version: '1', projectsDir: '/p' });
  expect(await read()).toMatchObject({ projectsDir: '/p' });
});
