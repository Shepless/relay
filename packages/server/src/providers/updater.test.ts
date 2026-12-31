import { BUILT_IN_ADAPTER_PACKAGES, COPILOT_PACKAGE } from '@relay-v3/contract';
import { npmToolInstallArgs } from '@relay-v3/storage/tool-installer';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { controlStore, fakeEngines, fakeTools, probeAnswer } from '../control/fixture';
import { SecretBox } from '../control/secret-box';
import { SubscriptionService } from '../index';

function adapterHome() {
  const homeDir = mkdtempSync(join(tmpdir(), 'relay-adapter-'));
  onTestFinished(() => rmSync(homeDir, { recursive: true, force: true }));
  const toolsDir = join(homeDir, '.relay', 'tools');
  const bin = join(toolsDir, 'bin');
  const imageBin = join(homeDir, 'opt', 'relay-tools', 'node', 'bin');
  mkdirSync(imageBin, { recursive: true });
  writeFileSync(join(imageBin, 'claude-agent-acp'), '#!/bin/sh\n', { mode: 0o555 });
  const tools = fakeTools({ homeDir, toolsDir, pathEnv: [bin, imageBin].join(delimiter) });
  tools.run.mockImplementation(async () => {
    // Simulate npm creating bin, requiring the updater to create the prefix first.
    if (!existsSync(bin)) mkdirSync(bin);
    writeFileSync(join(bin, 'claude-agent-acp'), '#!/bin/sh\n', { mode: 0o755 });
    return { code: 0, stdout: '' };
  });
  return { tools, bin, imageBin };
}

/** A service over a fresh store with an npm connector `oc` (pinned to 1.0.0), a uvx one `py` and the built-in `agy`. */
function updating(tools = fakeTools()) {
  const store = controlStore({ now: 1_000 });
  const service = new SubscriptionService(store, fakeEngines([]), tools);
  service.add({ op: 'add', id: 'oc', providerKey: 'acp', label: 'OpenCode', launch: { command: 'npx', args: ['-y', 'opencode-ai@1.0.0', 'acp'], env: {} } });
  service.add({ op: 'add', id: 'py', providerKey: 'acp', label: 'Fast Agent', launch: { command: 'uvx', args: ['fast-agent-acp'], env: {} } });
  service.add({ op: 'add', providerKey: 'agy', label: 'Antigravity' });
  service.add({ op: 'add', id: 'own', providerKey: 'acp', label: 'Own', launch: { command: '/opt/own/agent', args: [], env: {} } });
  return { store, service, tools };
}

test('updates check the ACP Registry first, then npm or PyPI, and a CLI its own --version', async () => {
  const fetched: string[] = [];
  const tools = fakeTools({
    fetchJson: async (url) => {
      fetched.push(url);
      if (url.includes('agentclientprotocol')) return { agents: [{ id: 'agy', version: '2.0.0' }, { id: 'oc', name: 'OpenCode', version: '1.4.0', distribution: { npx: { package: 'opencode-ai@1.4.0' } } }] };
      if (url.includes('pypi')) return { info: { version: '0.3.0' } };
      if (url.includes('npmjs')) return { version: '0.9.0' };
      throw new Error('offline');
    },
  });
  tools.run.mockResolvedValue({ code: 0, stdout: 'agy 1.9.0\n' });
  const { store, service } = updating(tools);
  service.add({ op: 'add', id: 'gem', providerKey: 'acp', label: 'Gemini', launch: { command: 'npx', args: ['-y', '@google/gemini-cli@0.8.0', '--experimental-acp'], env: {} } });

  const version = (id: string) => store.subscriptions.get(id)!.version;
  const failure = { bad: true, text: 'Update failed', undo: null };
  store.subscriptions.recordVersion('agy', { ...version('agy'), note: failure });
  await service.checkUpdates();

  expect(version('oc')).toMatchObject({ current: '1.0.0', available: '1.4.0', packageName: 'opencode-ai', updateKind: 'npm' });
  expect(version('py')).toMatchObject({ current: null, available: '0.3.0', packageName: 'fast-agent-acp', updateKind: 'uvx' });
  expect(version('agy')).toMatchObject({ current: '1.9.0', available: '2.0.0', updateKind: 'cli', note: failure });
  expect(version('own')).toMatchObject({ available: null, updateKind: 'own' });
  expect(version('gem')).toMatchObject({ current: '0.8.0', available: '0.9.0', packageName: '@google/gemini-cli', updateKind: 'npm' });
  expect(fetched.sort()).toEqual(['https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json', 'https://pypi.org/pypi/fast-agent-acp/json', 'https://registry.npmjs.org/@google%2Fgemini-cli/latest']);

  tools.run.mockResolvedValue({ code: 0, stdout: 'agy 2.0.0\n' });
  await service.checkUpdates('agy');
  expect(version('agy')).toMatchObject({ current: '2.0.0', available: null, note: null });
});

test('an offline check keeps the update failure for a pinned package', async () => {
  const { store, service } = updating();
  const failure = { bad: true, text: 'Update failed', undo: null };
  store.subscriptions.recordVersion('oc', { ...store.subscriptions.get('oc')!.version, note: failure });

  await service.checkUpdates('oc');

  expect(store.subscriptions.get('oc')!.version).toMatchObject({ current: '1.0.0', available: null, note: failure });
});

test('a probe checks for updates at once, an installed built-in adapter against its npm package', async () => {
  const fetched: string[] = [];
  const tools = fakeTools({
    fetchJson: async (url) => {
      fetched.push(url);
      if (url.includes('claude-agent-acp')) return { version: '0.115.1' };
      if (url.includes('codex-acp')) return { version: '0.9.0' };
      throw new Error('offline');
    },
  });
  tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: '0.115.0' }));
  const { store, service } = updating(tools);
  service.add({ op: 'add', id: 'cl', providerKey: 'claude', label: 'Claude', launch: { command: 'claude-agent-acp', args: [], env: {} } });
  service.add({ op: 'add', id: 'cx', providerKey: 'codex', label: 'Codex', launch: { command: 'codex-acp', args: [], env: {} } });
  service.add({ op: 'add', id: 'pinned', providerKey: 'codex', label: 'Pinned', launch: { command: '/usr/local/bin/codex-acp', args: [], env: {} } });

  await service.probe('cl', true);
  expect(store.subscriptions.get('cl')!.version).toMatchObject({ current: '0.115.0', available: '0.115.1', packageName: '@agentclientprotocol/claude-agent-acp', updateKind: 'cli' });

  await service.probe('cx', true);
  expect(store.subscriptions.get('cx')!.version).toMatchObject({ current: '0.115.0', available: null, packageName: '@agentclientprotocol/codex-acp', updateKind: 'cli' });
  expect(fetched).toContain('https://registry.npmjs.org/@agentclientprotocol%2Fcodex-acp/latest');

  await service.probe('pinned', true);
  expect(store.subscriptions.get('pinned')!.version).toMatchObject({ available: null, packageName: null, updateKind: 'own' });
  const pinned = store.subscriptions.get('pinned');
  tools.run.mockClear();
  await expect(service.update('pinned', '0.9.0')).rejects.toThrow('update it yourself');
  expect(store.subscriptions.get('pinned')).toEqual(pinned);
  expect(tools.run).not.toHaveBeenCalled();
});

test('Copilot\'s CLI is updated in place only where Relay installed it (its tools prefix); any other copy is the owner\'s, so Update never hits an unsupported command', async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-copilot-'));
  try {
    const toolsDir = join(root, 'tools');
    const otherBin = join(root, 'homebrew-bin');
    for (const dir of [join(toolsDir, 'bin'), otherBin]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'copilot'), '#!/bin/sh\n', { mode: 0o755 });
    }
    const setup = (pathEnv: string) => {
      const tools = fakeTools({ toolsDir, pathEnv, fetchJson: async () => ({ version: '1.0.5' }) });
      tools.run.mockResolvedValue({ code: 0, stdout: 'GitHub Copilot CLI 1.0.2\n', stderr: '' });
      tools.probe.mockResolvedValue(probeAnswer(['gpt'], { agentVersion: '1.0.2' }));
      const { store, service } = updating(tools);
      service.add({ op: 'add', id: 'cp', providerKey: 'copilot', label: 'Copilot', launch: { command: 'copilot', args: ['--acp'], env: {} } });
      return { tools, store, service };
    };

    // Relay's tools/bin leads PATH: the update lands in that prefix, where the probed program lives
    const managed = setup([join(toolsDir, 'bin'), otherBin].join(delimiter));
    await managed.service.checkUpdates('cp');
    expect(managed.store.subscriptions.get('cp')!.version).toMatchObject({ current: '1.0.2', available: '1.0.5', packageName: 'copilot', updateKind: 'cli' });
    managed.tools.run.mockClear();
    managed.tools.probe.mockResolvedValueOnce(probeAnswer(['gpt'], { agentVersion: '1.0.5' }));
    await managed.service.update('cp', '1.0.5');
    expect(managed.tools.run.mock.calls).toEqual([['npm', npmToolInstallArgs(toolsDir, [`${COPILOT_PACKAGE}@1.0.5`]), 120_000]]);
    expect(managed.store.subscriptions.get('cp')!.version).toMatchObject({ current: '1.0.5', note: { bad: false, undo: '1.0.2' } });

    // a copy ahead of Relay's on PATH (Homebrew), or none in it, would shadow an install into the prefix: the owner's
    for (const pathEnv of [otherBin, '']) {
      const unmanaged = setup(pathEnv);
      await unmanaged.service.checkUpdates('cp');
      expect(unmanaged.store.subscriptions.get('cp')!.version).toMatchObject({ available: null, packageName: null, updateKind: 'own' });
      await expect(unmanaged.service.update('cp', '1.0.5')).rejects.toThrow('update it yourself');
      expect(unmanaged.tools.run).not.toHaveBeenCalled();
    }

    // a path-pinned program bypasses PATH entirely
    const pinned = setup([join(toolsDir, 'bin')].join(delimiter));
    pinned.service.add({ op: 'add', id: 'cp-pinned', providerKey: 'copilot', label: 'Pinned Copilot', launch: { command: '/opt/bin/copilot', args: ['--acp'], env: {} } });
    await pinned.service.checkUpdates('cp-pinned');
    expect(pinned.store.subscriptions.get('cp-pinned')!.version).toMatchObject({ available: null, packageName: null, updateKind: 'own' });
    await expect(pinned.service.update('cp-pinned', '1.0.5')).rejects.toThrow('update it yourself');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a package update switches the launch only after the candidate version answered over ACP, and can be undone the same way', async () => {
  const { store, service, tools } = updating();
  const launchOf = () => store.subscriptions.get('oc')!.launch.args;

  tools.probe.mockRejectedValueOnce(new Error('npx: exited (1) before it answered over ACP'));
  await service.update('oc', '1.5.0');
  expect(launchOf()).toEqual(['-y', 'opencode-ai@1.0.0', 'acp']);
  expect(store.subscriptions.get('oc')).toMatchObject({ status: 'ready', version: { trying: null, note: { bad: true, undo: null, text: expect.stringContaining('Nothing was changed') } } });

  tools.probe.mockResolvedValueOnce(probeAnswer(['big-pickle'], { agentVersion: '1.5.0' }));
  await service.update('oc', '1.5.0');
  expect(tools.probe).toHaveBeenLastCalledWith({ command: 'npx', args: ['-y', 'opencode-ai@1.5.0', 'acp'], env: {} }, expect.anything());
  expect(store.subscriptions.get('oc')).toMatchObject({
    status: 'ready', launch: { args: ['-y', 'opencode-ai@1.5.0', 'acp'] }, models: [{ id: 'big-pickle' }],
    version: { current: '1.5.0', trying: null, note: { bad: false, undo: '1.0.0' } },
  });

  await service.update('oc', store.subscriptions.get('oc')!.version.note!.undo!);
  expect(launchOf()).toEqual(['-y', 'opencode-ai@1.0.0', 'acp']);

  await service.update('py', '0.3.0');
  expect(store.subscriptions.get('py')!.launch.args).toEqual(['fast-agent-acp==0.3.0']);
});

test('an invalid version and an own binary are refused with nothing changed; a CLI runs only its static self-update, then is probed', async () => {
  const { store, service, tools } = updating();
  const before = store.subscriptions.list();

  await expect(service.update('oc', '1.0.0; rm -rf /')).rejects.toThrow('is not a version');
  await expect(service.update('own')).rejects.toThrow('update it yourself');
  expect(store.subscriptions.list()).toEqual(before);
  expect(tools.probe).not.toHaveBeenCalled();

  tools.probe.mockResolvedValueOnce(probeAnswer(['gemini'], { agentVersion: '2.0.0' }));
  await service.update('agy', '2.0.0');
  expect(tools.run.mock.calls).toEqual([['agy', ['update'], 120_000]]);
  expect(tools.probe).toHaveBeenCalledWith({ command: 'agy', args: ['acp'], env: {} }, expect.anything());
  expect(store.subscriptions.get('agy')).toMatchObject({ launch: { command: 'agy', args: ['acp'] }, version: { current: '2.0.0', updateKind: 'cli', note: { bad: false, undo: null } } });

  tools.run.mockResolvedValueOnce({ code: 1, stdout: '' });
  await service.update('agy');
  expect(store.subscriptions.get('agy')!.version.note).toMatchObject({ bad: true, text: expect.stringContaining('exited 1') });
});

test('a fresh managed install takes precedence over the read-only adapter and can be undone', async () => {
  const { tools } = adapterHome();
  tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: '0.115.0' }));
  const { store, service } = updating(tools);
  service.add({ op: 'add', id: 'cl', providerKey: 'claude', label: 'Claude', launch: { command: 'claude-agent-acp', args: [], env: {} } });

  await service.probe('cl', true);
  expect(existsSync(tools.toolsDir)).toBe(false);
  tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: '0.117.1' }));
  await service.update('cl', '0.117.1');

  expect(tools.run.mock.calls).toEqual([['npm', npmToolInstallArgs(tools.toolsDir, [`${BUILT_IN_ADAPTER_PACKAGES['claude-agent-acp']}@0.117.1`]), 120_000]]);
  expect(tools.probe).toHaveBeenLastCalledWith({ command: 'claude-agent-acp', args: [], env: {} }, expect.anything());
  expect(store.subscriptions.get('cl')).toMatchObject({ launch: { command: 'claude-agent-acp' }, version: { current: '0.117.1', updateKind: 'cli', note: { bad: false, undo: '0.115.0' } } });

  await service.update('cl', store.subscriptions.get('cl')!.version.note!.undo!);
  expect(store.subscriptions.get('cl')!.version.current).toBe('0.115.0');

  // an adapter that reports no version keeps its last one: `npm --version` is npm's, never asked
  tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: null }));
  await service.update('cl', '0.118.0');
  expect(tools.run.mock.calls.every(([command, args]) => command === 'npm' && args[0] === 'install')).toBe(true);
  expect(store.subscriptions.get('cl')!.version).toMatchObject({ current: '0.115.0', note: { bad: false, undo: null } });

  // A partial version could reinstall a different patch release.
  tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: '0.115' }));
  await service.update('cl', 'latest');
  tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: '0.117.1' }));
  await service.update('cl', '0.117.1');
  expect(store.subscriptions.get('cl')!.version.note).toMatchObject({ bad: false, undo: null });
});

test('an adapter update is not reported as done while an older copy is what runs', async () => {
  const { tools, bin, imageBin } = adapterHome();
  tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: '0.115.0' }));
  const { store, service } = updating(tools);
  service.add({ op: 'add', id: 'cl', providerKey: 'claude', label: 'Claude', launch: { command: 'claude-agent-acp', args: [], env: {} } });
  const noteAfterUpdate = async (id: string) => {
    await service.update(id, '0.117.1');
    return store.subscriptions.get(id)!.version.note;
  };

  expect(await noteAfterUpdate('cl')).toMatchObject({ bad: true, text: expect.stringContaining('answered as version 0.115.0, not 0.117.1') });
  // another copy first on PATH is refused even when the adapter reports no version
  const env = { PATH: [imageBin, bin].join(delimiter) };
  service.add({ op: 'add', id: 'shadowed', providerKey: 'claude', label: 'Shadowed', launch: { command: 'claude-agent-acp', args: [], env } });
  tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: null }));
  expect(await noteAfterUpdate('shadowed')).toMatchObject({ bad: true, text: expect.stringContaining(`runs from ${join(imageBin, 'claude-agent-acp')}`) });
});

test('an update waits for a probe under way, a second update meanwhile is refused, and a check during it writes nothing over it', async () => {
  const release: (() => void)[] = [];
  const tools = fakeTools({ fetchJson: async () => ({ agents: [{ id: 'oc', version: '1.4.0', distribution: { npx: { package: 'opencode-ai@1.4.0' } } }] }) });
  const { store, service } = updating(tools);
  tools.probe.mockImplementationOnce(() => new Promise((resolve) => release.push(() => resolve(probeAnswer(['opus'])))));
  const probing = service.probe('oc', true);

  const first = service.update('oc', '1.5.0');
  await expect(service.update('oc', '1.6.0')).rejects.toThrow('already updating');
  const checking = service.checkUpdates('oc');
  await vi.waitFor(() => expect(release).toHaveLength(1));
  tools.probe.mockResolvedValueOnce(probeAnswer(['opus'], { agentVersion: '1.5.0' }));
  release[0]!();
  await Promise.all([probing, first, checking]);

  expect(tools.probe).toHaveBeenCalledTimes(2);
  expect(store.subscriptions.get('oc')).toMatchObject({
    status: 'ready', launch: { args: ['-y', 'opencode-ai@1.5.0', 'acp'] },
    version: { current: '1.5.0', trying: null, available: null, note: { bad: false, undo: '1.0.0' } },
  });
});

test('a self-update installs without the connector\'s decrypted secrets, which only the probe of the updated CLI receives', async () => {
  const { tools } = adapterHome();
  const store = controlStore({ now: 1_000 });
  const box = new SecretBox(Buffer.alloc(32, 7));
  const service = new SubscriptionService(store, fakeEngines([]), tools, () => 1_000, box);
  service.add({ op: 'add', id: 'cl', providerKey: 'claude', label: 'Claude', launch: { command: 'claude-agent-acp', args: [], env: { PLAIN: 'visible' } } });
  store.subscriptions.setSecret('cl', 'ANTHROPIC_API_KEY', box.seal('cl:ANTHROPIC_API_KEY', 'sk-ant-sentinel'));
  tools.probe.mockResolvedValue(probeAnswer(['opus'], { agentVersion: '0.117.1' }));

  await service.update('cl', '0.117.1');

  expect(JSON.stringify(tools.run.mock.calls)).not.toContain('sk-ant-sentinel');
  expect(tools.probe).toHaveBeenLastCalledWith({ command: 'claude-agent-acp', args: [], env: { PLAIN: 'visible', ANTHROPIC_API_KEY: 'sk-ant-sentinel' } }, expect.anything());
  expect(store.subscriptions.get('cl')!.version.note).toMatchObject({ bad: false });
});

test('a probe persists planTier onto auth.account while keeping existing email/label, and preserves account when planTier is absent', async () => {
  const { store, service, tools } = updating();
  store.subscriptions.setAccount('agy', { label: null, email: 'owner@example.test', plan: null });
  tools.probe.mockResolvedValueOnce(probeAnswer(['gemini'], { planTier: 'Ultra' }));
  await service.probe('agy', true);
  expect(store.subscriptions.get('agy')!.auth.account).toEqual({ label: null, email: 'owner@example.test', plan: 'Ultra' });

  tools.probe.mockResolvedValueOnce(probeAnswer(['gemini'], { planTier: null }));
  await service.probe('agy', true);
  expect(store.subscriptions.get('agy')!.auth.account).toEqual({ label: null, email: 'owner@example.test', plan: 'Ultra' });
});
