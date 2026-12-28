import { RELAY_SUDOERS, type WorkerFrame } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { createAdminDrop, dropAdmin, type Sudo } from './admin';
import { freshCapabilities } from './probe';

/** A fake `sudo` over a one-file machine: only `cat` reads it, and `mv` is the swap. */
function machine(content: string, failOn?: string) {
  const ran: string[] = [];
  const run: Sudo = async (args) => {
    ran.push(args[0]!);
    if (args[0] === failOn) throw new Error(`${failOn} failed`);
    return args[0] === 'cat' ? content : '';
  };
  return { ran, run };
}

test('the legacy rule is verified in full, then replaced by the marker with the swap as the last privileged command', async () => {
  const { ran, run } = machine(`${RELAY_SUDOERS.policy}\n`);
  await dropAdmin(run);
  expect(ran).toEqual(['cat', 'sh', 'chmod', 'mv']);
});

test.each([
  ['an extra rule', `${RELAY_SUDOERS.policy}\nother ALL=(ALL) ALL\n`],
  ['a different rule', 'relay ALL=(ALL) ALL\n'],
  ['the marker already', RELAY_SUDOERS.marker],
])('%s is refused with nothing written', async (_name, content) => {
  const { ran, run } = machine(content);
  await expect(dropAdmin(run)).rejects.toThrow('nothing was changed');
  expect(ran).toEqual(['cat']);
});

test('a failed swap removes the staged file and reports why', async () => {
  const { ran, run } = machine(RELAY_SUDOERS.policy, 'mv');
  await expect(dropAdmin(run)).rejects.toThrow('mv failed');
  expect(ran.at(-1)).toBe('rm');
});

test('answers drop_admin with the outcome and fresh capabilities, and ignores other frames', async () => {
  const capabilities = freshCapabilities(async () => ({ os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1, tools: [], browser: { ready: false }, webgl: { ready: false }, admin: 'none' }));
  const sent: WorkerFrame[] = [];
  const session = { signal: new AbortController().signal, send: (frame: WorkerFrame) => void sent.push(frame) };
  const drop = createAdminDrop({ capabilities, run: machine('other').run, log: () => undefined });
  expect(drop.handle({ type: 'logs', requestId: 'x', lines: 1 }, session)).toBe(false);
  expect(drop.handle({ type: 'drop_admin', requestId: 'r' }, session)).toBe(true);
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ type: 'admin_dropped', requestId: 'r', ok: false, capabilities: { admin: 'none' } });
});
