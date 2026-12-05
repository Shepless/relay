import * as assert from 'node:assert/strict';
import type { CommandRunner } from '../commands/CommandRunner';
import type { LogFacts } from '../store/StoreCore';
import { cleanOldImages, imagesToRemove } from './imageCleanup';

const REPO = '10.99.0.1:5000/shepless/relay';
const recipe = { kind: 'registry' as const, registry: 'http://10.99.0.1:5000/', image: 'shepless/relay' };
const listing = [
  ...['v1.5.0', 'v1.0.0', 'v1.3.0', 'v1.2.0', 'v1.4.0', 'v1.1.0', 'latest', '<none>'].map((tag) => `${REPO}:${tag}`),
  `${REPO}-other:v0.1.0`, 'registry:2', '10.99.0.1:5000/shepless/relay2:v0.0.1', `${REPO}:v1.10.0`,
].join('\n');

function fake(rmiCode = 0) {
  const ran: string[] = [];
  const commands: CommandRunner = {
    run: async ({ command }) => {
      ran.push(command);
      return command.startsWith('docker images') ? { code: 0, timedOut: false, tail: listing } : { code: rmiCode, timedOut: false, tail: rmiCode ? 'image is being used' : 'ok' };
    },
  };
  const logged: { level: string; facts: LogFacts }[] = [];
  const log = { info: (_e: string, facts: LogFacts = {}) => void logged.push({ level: 'info', facts }), warn: (_e: string, facts: LogFacts = {}) => void logged.push({ level: 'warn', facts }) };
  return { ran, commands, logged, log };
}

suite('release image clean-up', () => {
  test('keeps-last-three: removes v1.0.0 to v1.2.0 of six versions', () => {
    const six = ['v1.0.0', 'v1.1.0', 'v1.2.0', 'v1.3.0', 'v1.4.0', 'v1.5.0', 'latest'].map((t) => `${REPO}:${t}`).join('\n');
    assert.deepEqual(imagesToRemove(six, REPO), [`${REPO}:v1.2.0`, `${REPO}:v1.1.0`, `${REPO}:v1.0.0`]);
    assert.deepEqual(imagesToRemove(listing, REPO), [`${REPO}:v1.3.0`, `${REPO}:v1.2.0`, `${REPO}:v1.1.0`, `${REPO}:v1.0.0`]);
  });

  test('scoped: only this repository, never latest or untagged, no prune, force or volume', async () => {
    const { ran, commands, log } = fake();
    await cleanOldImages(commands, '/p', recipe, log);
    const removals = ran.filter((c) => c.startsWith('docker rmi '));
    assert.equal(removals.length, 4);
    for (const command of removals) {
      assert.match(command, new RegExp(`^docker rmi '${REPO.replace(/\./g, '\\.')}:v\\d+\\.\\d+\\.\\d+'$`));
    }
    assert.ok(!removals.some((c) => /latest|none|other|relay2|registry:2/.test(c.replace(REPO, ''))));
    assert.ok(!ran.some((c) => /prune|--force|-f |volume/.test(c)));
  });

  test('cleanup-never-fails-release: a refused removal is logged and skipped', async () => {
    const { ran, commands, logged, log } = fake(1);
    await cleanOldImages(commands, '/p', recipe, log);
    assert.equal(ran.filter((c) => c.startsWith('docker rmi ')).length, 4);
    assert.equal(logged.filter((l) => l.level === 'warn').length, 4);
    await cleanOldImages({ run: async () => { throw new Error('no docker'); } }, '/p', recipe, log);
    assert.equal(logged[logged.length - 1].level, 'warn');
  });
});
