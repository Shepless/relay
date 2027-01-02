import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RPC_CATALOG } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { afterEach, beforeAll, expect, test, describe, beforeEach, vi, onTestFinished } from 'vitest';
import { projectDataDir } from '../../src/http/layout';
import { addProjectHandlers } from '../../src/control/add-project';
import { controlStore } from './fixture';
import { cloneRepository } from '../../src/control/projects';
import { systemViews } from '../../src/ws/system-views';
import { projectIconHandlers } from '../../src/control/project-icon';
import { randomBytes } from 'node:crypto';
import { loadIntegrationKey, SecretBox } from '../../src/control/secret-box';
import { IntegrationsService } from '../../src/control/integrations';
import { McpServersService, type McpConfig } from '../../src/control/mcp-servers';

describe('add-project', () => {
  let dir = '';
  const restored: (() => void)[] = [];
  afterEach(() => {
    restored.splice(0).forEach((restore) => restore());
    rmSync(dir, { recursive: true, force: true });
  });

  const commit = (root: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: root });

  let starter: string;
  beforeAll(() => {
    starter = mkdtempSync(join(tmpdir(), 'add-project-starter-'));
    execFileSync('git', ['init', '--quiet', '-b', 'main', starter]);
    commit(starter, 'commit', '--quiet', '--allow-empty', '-m', 'initial');
    return () => rmSync(starter, { recursive: true, force: true });
  });

  function repo(name: string, files: Record<string, string> = {}, tracked: string[] = []): string {
    const root = join(dir, name);
    cpSync(starter, root, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    if (tracked.length > 0) {
      commit(root, 'add', ...tracked);
      commit(root, 'commit', '--quiet', '-m', 'x');
    }
    return root;
  }

  function setup() {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'add-project-')));
    const home = join(dir, 'home');
    mkdirSync(home);
    const store = controlStore({ now: 0 });
    return { store, home, handlers: addProjectHandlers({ store, home, projectsDir: join(dir, 'projects') }) };
  }

  /** Clones of `https://example.test/o/r.git` come from a local repository. */
  function origin(files: Record<string, string> = {}): string {
    const root = repo('origin', files, Object.keys(files));
    const saved = { ...process.env };
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${root}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/o/r.git' });
    restored.push(() => { process.env = saved; });
    return root;
  }
  const URL_ = 'https://example.test/o/r.git';

  test('a setup the repository refuses adds nothing', async () => {
    const { handlers, store } = setup();
    const root = repo('shop');
    const before = store.projects.count();
    const input = { op: 'folder' as const, path: root };
    expect(() => RPC_CATALOG['global.projects.add'].input.parse({ ...input, setup: { importAiDoc: 'CLAUDE.md' } })).toThrow('$.setup.importAiDoc: unknown key');
    await expect(handlers['global.projects.add']({ ...input, setup: { targetBranch: 'nope' } })).rejects.toThrow('no local branch');
    expect(store.projects.count()).toBe(before);
  });

  test('inspecting a repository never runs its own fsmonitor command', async () => {
    const { handlers } = setup();
    const root = repo('trap', { '.gitignore': '.env\n', '.env': 'A=1' });
    const ran = join(dir, 'ran');
    writeFileSync(join(dir, 'hook.sh'), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    commit(root, 'config', 'core.fsmonitor', join(dir, 'hook.sh'));
    expect((await handlers['global.projects.browse']({ op: 'inspect', path: root })).inspection?.envFiles).toEqual(['.env']);
    expect(existsSync(ran)).toBe(false);
  });

  test('a staged clone is inspected without being added, and only such a clone can be discarded', async () => {
    const { handlers, store, home } = setup();
    origin({ 'go.mod': 'module m\n' });
    const before = store.projects.count();
    const staged = await handlers['global.projects.browse']({ op: 'clone', url: URL_ });
    expect(staged.inspection).toMatchObject({ name: 'r' });
    expect(store.projects.count()).toBe(before);

    const own = repo('mine');
    await expect(handlers['global.projects.browse']({ op: 'discardClone', path: own })).rejects.toThrow('not a clone');
    await handlers['global.projects.browse']({ op: 'discardClone', path: staged.path });
    expect([existsSync(staged.path), existsSync(own)]).toEqual([false, true]);

    const again = await handlers['global.projects.browse']({ op: 'clone', url: URL_ });
    const { projectId } = await handlers['global.projects.add']({ op: 'folder', path: again.path });
    // added with no reviewed setup, it still never imports a committed legacy setup on its first start
    const conn = openProjectDatabase(join(projectDataDir(home, projectId as string), 'project.db'));
    try {
      expect(conn.db.prepare('SELECT local_files_json AS files, legacy_setup AS legacy FROM project_settings').get()).toEqual({ files: '[]', legacy: 'imported' });
    } finally {
      conn.db.close();
    }
    await expect(handlers['global.projects.browse']({ op: 'discardClone', path: again.path })).rejects.toThrow('not a clone');
    expect(existsSync(again.path)).toBe(true);
  });

});

describe('projects', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });

  let dir: string;
  let root: string;
  let origin: string;
  const saved = { ...process.env };

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'clone-')));
    root = join(dir, 'projects');
    origin = join(dir, 'origin');
    mkdirSync(origin);
    git(origin, 'init', '--quiet', '-b', 'main');
    writeFileSync(join(origin, 'a.txt'), 'a');
    git(origin, 'add', '.');
    git(origin, 'commit', '--quiet', '-m', 'one');
    git(origin, 'branch', 'dev');
    // the allowed remotes are mapped onto the local repository, so no network is touched
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/o/r.git',
      GIT_CONFIG_KEY_1: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_1: 'git@example.test:o/r.git',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    // Restored in place: replacing `process.env` would detach it from the environment child processes inherit.
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  });

  test.each([
    ['ext::sh -c touch% /tmp/x', undefined],
    ['https://example.test/o/r.git', '../escape'],
  ])('refuses %s with folder %s and leaves nothing behind', async (url, folder) => {
    await expect(cloneRepository({ url, projectsRoot: root, folder })).rejects.toThrow();
    expect(readdirSync(dir)).toEqual(['origin']);
  });

  test('a failed clone removes its folder and never shows credentials', async () => {
    process.env['GIT_CONFIG_COUNT'] = '0';
    const error = await cloneRepository({ url: 'https://user:secret@127.0.0.1:1/o/r.git', projectsRoot: root }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('secret');
    expect(readdirSync(root)).toEqual([]);
  });

  test('git runs without the sidecar token, though the server holds it', async () => {
    const bin = join(dir, 'bin');
    const dump = join(dir, 'env.txt');
    mkdirSync(bin);
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    // a wrapper that records what the child inherited, then runs the real git
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nenv >> '${dump}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    Object.assign(process.env, { PATH: `${bin}:${process.env['PATH']}`, RELAY_DOCKER_TOKEN: 'sentinel-1', updater_token: 'sentinel-2' });

    await cloneRepository({ url: 'https://example.test/o/r.git', projectsRoot: root });

    const seen = readFileSync(dump, 'utf8');
    expect(seen).toContain('GIT_TERMINAL_PROMPT=0');
    expect(seen).not.toMatch(/sentinel-/);
  });

});

describe('project-icon', () => {
  const png = (tail = 'a'): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tail)]);
  let dir = '';
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'project-icon-')));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function write(root: string, files: Record<string, string | Buffer>): string {
    for (const [file, data] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), data);
    }
    return root;
  }

  function setup(files: Record<string, string | Buffer>) {
    const home = join(dir, 'home');
    const repo = write(join(dir, 'repo'), files);
    const store = controlStore({ now: 0 });
    store.projects.add({ id: 'p-r', name: 'R', path: repo, position: 2 });
    const set = projectIconHandlers({ store, home })['global.projects.setIcon'];
    const listed = () => {
      const view = systemViews(store, () => 'cold', () => [], () => [])('projects') as unknown as { value: { projects: { projectId: string; iconUrl?: string | null }[] } };
      return view.value.projects.find((each) => each.projectId === 'p-r')?.iconUrl;
    };
    return { home, repo, store, set, listed };
  }

  test('an icon outside the repository, of no allowed type or too large is refused', async () => {
    const { repo, set, listed } = setup({ 'notes.png': 'not an image', 'big.png': png('x'.repeat(256 * 1024)) });
    write(dir, { 'outside.png': png() });
    symlinkSync(join(dir, 'outside.png'), join(repo, 'link.png'));
    for (const [path, reason] of [
      ['../outside.png', 'within the repository'],
      [join(dir, 'outside.png'), 'within the repository'],
      ['link.png', 'leads outside'],
      ['notes.png', 'must be a PNG'],
      ['big.png', 'over 256 KB'],
      ['missing.png', 'no file'],
    ] as const) {
      await expect(set({ op: 'set', projectId: 'p-r', path })).rejects.toThrow(reason);
    }
    await expect(set({ op: 'upload', projectId: 'p-r', data: png().toString('base64'), mime: 'image/svg+xml' })).rejects.toThrow('not image/svg+xml');
    await expect(set({ op: 'upload', projectId: 'p-r', data: '!!', mime: 'image/png' })).rejects.toThrow('base64');
    expect(listed()).toBeNull();
  });

});

describe('secret-box', () => {
  const SECRET = 'dckr_pat_SENTINEL_a1b2';

  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'relay-secret-box-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  test('a sealed secret opens only for its own row and key: a fresh IV each time, tampering and swapped rows read as unreadable', async () => {
    const box = new SecretBox(await loadIntegrationKey(home()));
    const first = box.seal('conn-a', SECRET);
    const again = box.seal('conn-a', SECRET);
    expect(first).toMatchObject({ keyVersion: 1, hint: '••••a1b2' });
    expect(Buffer.from(first.blob).subarray(0, 12)).not.toEqual(Buffer.from(again.blob).subarray(0, 12));
    expect(Buffer.from(first.blob).toString('latin1')).not.toContain('SENTINEL');
    expect(box.open('conn-a', first.blob, 1)).toBe(SECRET);

    const tampered = Buffer.from(first.blob);
    tampered[tampered.length - 1]! ^= 1;
    expect(box.open('conn-a', tampered, 1)).toBeNull();
    expect(box.open('conn-b', first.blob, 1)).toBeNull();
    expect(box.open('conn-a', first.blob, 2)).toBeNull();
    expect(box.open('conn-a', new Uint8Array(4), 1)).toBeNull();
    // restored onto a host with another key: unreadable, never a crash
    expect(new SecretBox(await loadIntegrationKey(home())).open('conn-a', first.blob, 1)).toBeNull();
  });

});

describe('integrations', () => {
  const SECRET = 'dckr_pat_SENTINEL_a1b2';
  const HUB = { registry: 'docker.io', username: 'me' };

  /** A registry at `https://registry-1.docker.io` answering `GET /v2/` 200 only to `me` + `SECRET` over Basic auth. */
  const hubFetch = (async (_url: string | URL | Request, init?: RequestInit) =>
    new Headers(init?.headers).get('authorization') === `Basic ${Buffer.from(`me:${SECRET}`).toString('base64')}`
      ? Response.json({})
      : new Response(`denied ${SECRET}`, { status: 401, headers: { 'www-authenticate': 'Basic realm="hub"' } })) as typeof fetch;

  function service(key = randomBytes(32), store = controlStore({ now: 1_000 }), get: typeof fetch = hubFetch) {
    let id = 0;
    return { store, key, integrations: new IntegrationsService(store, new SecretBox(key), get, () => 2_000, () => `conn-${++id}`) };
  }

  /** Whatever `work` returns or throws, as text, so a leaked secret anywhere in it is found. */
  async function seen(work: () => unknown): Promise<string> {
    try {
      return JSON.stringify(await work());
    } catch (error) {
      return error instanceof Error ? `${error.message}` : String(error);
    }
  }

  test('add, edit, list, test and their refusals never carry the secret; the stored secret is sealed and masked', async () => {
    const { store, integrations } = service();
    const outputs = [
      await seen(() => integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET })),
      await seen(() => integrations.list()),
      await seen(() => integrations.test({ id: 'conn-1' })),
      await seen(() => integrations.test({ config: HUB, secret: `${SECRET}x` })),
      await seen(() => integrations.edit({ id: 'conn-1', label: 'Docker Hub', secret: SECRET })),
      await seen(() => integrations.add({ integrationKey: 'docker-registry', label: 'Bad', config: { registry: 'evil.io/../x', username: 'me' }, secret: SECRET })),
      await seen(() => integrations.resolveRegistryAuth('conn-1', 'ghcr.io')),
    ];
    expect(outputs.join('\n')).not.toContain('SENTINEL');
    expect(store.integrations.get('conn-1')).toMatchObject({ label: 'Docker Hub', hasSecret: true, secretHint: '••••a1b2', status: 'untested' });
    expect(Buffer.from(store.integrations.secretRow('conn-1')!.secretBlob!).toString('latin1')).not.toContain('SENTINEL');
  });

  test('an edit cannot move a kept secret to another endpoint: it needs a new secret or the old one cleared', () => {
    const { store, integrations } = service();
    integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET });
    expect(() => integrations.edit({ id: 'conn-1', config: { registry: 'attacker.example:5000', username: 'me', scheme: 'http' } })).toThrow('only sent to docker.io');
    // a downgrade of the same host to plain HTTP is a move too (Docker Hub alone ignores the scheme)
    integrations.add({ integrationKey: 'docker-registry', label: 'GHCR', config: { registry: 'ghcr.io', username: 'me' }, secret: SECRET });
    expect(() => integrations.edit({ id: 'conn-2', config: { registry: 'ghcr.io', username: 'me', scheme: 'http' } })).toThrow('only sent to ghcr.io');
    expect(store.integrations.get('conn-1')?.config).toEqual(HUB);
    // the same endpoint, a new username and a new label keep the secret
    expect(integrations.edit({ id: 'conn-1', label: 'Hub 2', config: { ...HUB, username: 'you' } })).toMatchObject({ hasSecret: true });
    // a new secret or a cleared one moves the connection
    expect(integrations.edit({ id: 'conn-1', config: { registry: 'quay.io', username: 'me' }, secret: 'fresh-token' })).toMatchObject({ config: { registry: 'quay.io' }, hasSecret: true });
    expect(integrations.edit({ id: 'conn-1', config: HUB, secret: null })).toMatchObject({ config: HUB, hasSecret: false });
    // with no secret kept there is nothing to redirect
    expect(integrations.edit({ id: 'conn-1', config: { registry: 'quay.io', username: 'me' } })).toMatchObject({ config: { registry: 'quay.io' } });
  });

  test('release credentials resolve only for the host the connection was saved for, and never for a removed or unreadable one', async () => {
    const { store, key, integrations } = service();
    integrations.add({ integrationKey: 'docker-registry', label: 'Hub', config: HUB, secret: SECRET });
    expect(integrations.resolveRegistryAuth('conn-1', 'registry-1.docker.io')).toEqual({ auth: { username: 'me', password: SECRET } });
    expect(integrations.resolveUpdateAuth('conn-1')).toEqual({ registry: 'docker.io', auth: { username: 'me', password: SECRET } });
    expect(integrations.resolveUpdateAuth(null)).toBeUndefined();
    // the scheme the connection was tested with is the one self-update reads and pulls through
    integrations.add({ integrationKey: 'docker-registry', label: 'Local', config: { registry: '10.0.0.5:5000', username: 'me', scheme: 'http' }, secret: SECRET });
    expect(integrations.resolveUpdateAuth('conn-2')).toEqual({ registry: '10.0.0.5:5000', scheme: 'http', auth: { username: 'me', password: SECRET } });
    // a job's registry credentials travel with the scheme the connection was saved with
    expect(integrations.resolveRegistryAuth('conn-2', '10.0.0.5:5000')).toEqual({ auth: { username: 'me', password: SECRET }, scheme: 'http' });
    expect(() => integrations.resolveRegistryAuth('conn-1', 'ghcr.io')).toThrow('Connection Hub is for docker.io, not ghcr.io');
    expect(() => integrations.resolveRegistryAuth('conn-1', 'not a host')).toThrow(/is for docker.io/);

    // restored onto a host with another key: refused plainly, and the connection asks for its token again
    const elsewhere = new IntegrationsService(store, new SecretBox(randomBytes(32)), hubFetch);
    expect(() => elsewhere.resolveRegistryAuth('conn-1', 'docker.io')).toThrow(/Re-enter the access token/);
    expect(store.integrations.get('conn-1')?.status).toBe('needs_secret');
    // already marked: reading it again writes nothing, so no change is announced that would re-trigger the read
    const record = vi.spyOn(store.integrations, 'recordTest');
    expect(() => elsewhere.resolveUpdateAuth('conn-1')).toThrow(/Re-enter the access token/);
    expect(record).not.toHaveBeenCalled();
    expect(new IntegrationsService(store, new SecretBox(key)).resolveRegistryAuth('conn-1', 'docker.io').auth.password).toBe(SECRET);

    integrations.remove('conn-1');
    expect(() => integrations.resolveRegistryAuth('conn-1', 'docker.io')).toThrow(/was removed/);
    expect(() => integrations.remove('conn-1')).toThrow(/No connection conn-1/);
  });

});

describe('mcp-servers', () => {
  const TOKEN = 'sk_live_SENTINEL_9f8e';
  const HTTP: Extract<McpConfig, { transport: 'http' }> = { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'headers', headers: [{ key: 'X-Api-Key', value: TOKEN }] };
  interface Probed { ok: boolean; message: string; toolCount: number | null; toolNames: string[]; httpKind: 'http' | 'sse'; authRequired: boolean; wwwAuthenticate: string | null }
  const OK_PROBE: Probed = { ok: true, message: 'Connected, 3 tools', toolCount: 3, toolNames: ['a', 'b', 'c'], httpKind: 'sse', authRequired: false, wwwAuthenticate: null };

  function setup(deps: ConstructorParameters<typeof McpServersService>[2] = {}) {
    const clock = { now: 1_000 };
    const store = controlStore(clock);
    const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
    let n = 0;
    const probeHttp = vi.fn(async (): Promise<Probed> => OK_PROBE);
    const probeStdio = vi.fn(async (): Promise<{ ok: boolean; message: string; toolCount: number | null; toolNames: string[] }> => ({ ok: true, message: 'Connected, 1 tools', toolCount: 1, toolNames: ['t'] }));
    const mcp = new McpServersService(store, box, { newId: () => `s${++n}`, now: () => 2_000, probeHttp, probeStdio, ...deps });
    return { store, box, mcp, probeHttp, probeStdio, clock };
  }

  const refusal = (work: () => unknown): string => {
    try {
      work();
    } catch (error) {
      return (error as { code: string }).code;
    }
    return 'none';
  };

  test('sealed values never leave; an unlocked row answers its value; the stored blob is ciphertext', () => {
    const { store, mcp } = setup();
    const added = mcp.add({ name: 'Docs', config: { ...HTTP, headers: [{ key: 'X-Api-Key', value: TOKEN }, { key: 'X-Team', value: 'blue-team', sealed: false }] } });
    expect(JSON.stringify([added, mcp.list()])).not.toContain('SENTINEL');
    const entries = [
      { kind: 'header', key: 'X-Api-Key', hint: '••••9f8e', sealed: true, value: null },
      { kind: 'header', key: 'X-Team', hint: '••••team', sealed: false, value: 'blue-team' },
    ];
    expect(added.entries).toEqual(entries);
    expect(mcp.list()[0]!.entries).toEqual(entries);
    expect(mcp.edit({ id: 's1', name: 'Docs 2' }).entries).toEqual(entries);
    expect(Buffer.from(store.mcpServers.secretRows('s1')[0]!.blob).toString('latin1')).not.toContain('SENTINEL');
  });

  test('an edit to another origin must enter header values again; the same origin keeps them', () => {
    const { mcp } = setup();
    mcp.add({ name: 'Docs', config: HTTP });
    const moved = (headers: { key: string; value?: string }[]): typeof HTTP => ({ ...HTTP, url: 'https://other.example.com/mcp', headers });
    expect(refusal(() => mcp.edit({ id: 's1', config: moved([{ key: 'X-Api-Key' }]) }))).toBe('invalid');
    expect(mcp.edit({ id: 's1', config: moved([{ key: 'X-Api-Key', value: 'fresh-value' }]) }).url).toBe('https://other.example.com/mcp');
    expect(mcp.edit({ id: 's1', config: { ...moved([{ key: 'X-Api-Key' }]), url: 'https://other.example.com/v2' } }).entries).toHaveLength(1);
    expect(refusal(() => mcp.edit({ id: 's1', config: { ...HTTP, headers: [{ key: 'X-New' }] } }))).toBe('invalid');
  });

  test('an edit that fails part-way keeps the server, its values and its sign-in as they were', () => {
    const { store, mcp } = setup();
    mcp.add({ name: 'Docs', config: { ...HTTP, authMode: 'oauth', headers: [] } });
    store.mcpServers.saveOauth(
      's1',
      { status: 'connected', issuer: null, authorizationEndpoint: null, tokenEndpoint: null, registrationEndpoint: null, resource: null, clientId: 'c', clientRegistration: 'manual', redirectUri: null, scope: null, grantedAt: 1, obtainedAt: 1, expiresAt: null, lastError: null },
      [{ key: 'access_token', secret: { blob: new Uint8Array([1]), keyVersion: 1, hint: '••••' } }],
    );
    const before = mcp.list();
    // the move forgets the sign-in first; the value without a stored or new secret then fails the write
    const input = { id: 's1', name: 'Docs', slug: 'docs', transport: 'http' as const, url: 'https://other.example.com/mcp', authMode: 'oauth' as const, command: null, args: [], defaultScope: 'lead_and_playbooks' as const };
    expect(() => store.mcpServers.save({ ...input, clearOauth: true, entries: [{ kind: 'header', key: 'X-Missing', sealed: true }] })).toThrow('no stored value');
    expect(mcp.list()).toEqual(before);
    expect(store.mcpServers.secretRows('s1')).toHaveLength(1);

    const cleared = vi.spyOn(store.mcpServers, 'clearOauth');
    expect(mcp.edit({ id: 's1', config: { ...HTTP, url: input.url, authMode: 'oauth', headers: [] } }).oauth).toBeNull();
    // forgotten inside the save's transaction, never in one of its own ahead of it
    expect(cleared).not.toHaveBeenCalled();
  });
});
