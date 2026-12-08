import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { COMPOSE_VARS } from './config';
import { relayHome } from './fixture';
import { mayAccess, optionBFaults, type Identity, type StatOf } from './isolation';

const DEPLOY = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'deploy');

interface Service {
  user?: string;
  group_add?: string[];
  env_file?: string[];
  volumes?: string[];
  environment?: Record<string, string>;
  healthcheck?: { test?: string[]; disable?: boolean };
}

const composeText = readFileSync(join(DEPLOY, 'docker-compose.yml'), 'utf8');
const { services } = JSON.parse(composeText) as { services: Record<string, Service> };
const dockerfile = readFileSync(join(DEPLOY, 'Dockerfile'), 'utf8');
const runtimeStage = dockerfile.slice(dockerfile.search(/^FROM .* AS runtime$/m));
const relay = services['relay'] ?? {};
const updater = services['relay-updater'] ?? {};

/** What the Dockerfile says: relay is node's UID/GID 1000 renamed; the agent's UID and group; the work root's mode. */
function deployFacts() {
  expect(dockerfile).toMatch(/usermod -l relay -d \/home\/relay -m node/);
  const agentGid = Number(/groupadd --gid (\d+) relay-agent/.exec(dockerfile)?.[1]);
  const agentUid = Number(/useradd --uid (\d+) --gid relay-agent .* relay-agent/.exec(dockerfile)?.[1]);
  const workMode = parseInt(/install -d -m (\d+) -o relay -g relay-agent \/home\/relay-agent\/work/.exec(dockerfile)?.[1] ?? '', 8);
  const [uid, gid] = (relay.user ?? '').split(':').map(Number);
  return { relayUid: uid ?? NaN, relayGid: gid ?? NaN, agentUid, agentGid, workMode };
}

test('the deploy stack mounts the Docker socket on relay-updater alone and hands it everything Compose needs to rerun the stack', () => {
  const withSocket = Object.entries(services).filter(([, service]) => service.volumes?.some((v) => v.startsWith('/var/run/docker.sock:')));
  expect(withSocket.map(([name]) => name)).toEqual(['relay-updater']);
  expect(dockerfile).toMatch(/install -d -m 0700 -o relay -g relay \/home\/relay\/\.relay-v3/);
  expect(dockerfile).toMatch(/^USER relay$/m);

  // every env file the stack names is mounted on relay-updater at the same path, and named in its config
  for (const file of relay.env_file ?? []) expect(updater.volumes).toContain(`${file}:${file}:ro`);
  expect(relay.env_file).toEqual([updater.environment?.['UPDATER_ENV_FILE']]);
  // every variable the file interpolates reaches relay-updater with the value the stack was started with
  const interpolated = [...new Set([...composeText.matchAll(/\$\{([A-Z_]+)/g)].map((m) => m[1] ?? ''))].sort();
  expect(interpolated).toEqual([...COMPOSE_VARS].sort());
  for (const name of interpolated) expect(updater.environment?.[name]).toMatch(new RegExp(`^\\$\\{${name}[:}]`));
  // the image's healthcheck probes Relay's port; the sidecar answers for itself
  expect(updater.healthcheck?.test?.join(' ')).toContain(`127.0.0.1:${updater.environment?.['UPDATER_PORT']}`);
});

test('the one runtime image carries ffmpeg/ffprobe and the pinned ACP adapter, and is stamped with the release it was built for', () => {
  expect(runtimeStage).toMatch(/^FROM node:22-bookworm-slim AS runtime$/m);
  // Debian's ffmpeg package installs both ffmpeg and ffprobe
  expect(runtimeStage).toMatch(/apt-get install -y --no-install-recommends [^\n]*\bffmpeg\b/);
  expect(runtimeStage).toMatch(/npm install -g [^\n]*@agentclientprotocol\/claude-agent-acp@0\.113\.0\b/);
  // declared in the runtime stage (an ARG does not cross stages) and carried into the server's environment
  expect(runtimeStage).toMatch(/^ARG RELAY_VERSION=""$/m);
  expect(runtimeStage).toMatch(/^\s*RELAY_VERSION=\$\{RELAY_VERSION\}/m);

  // relay-v3 ships one Dockerfile and one compose file: these
  const listed = spawnSync('git', ['ls-files', '--', '.'], { cwd: join(DEPLOY, '..'), encoding: 'utf8' }).stdout.split('\n');
  const packaging = listed.filter((file) => /(^|\/)(Dockerfile|(docker-)?compose\.ya?ml)$/.test(file));
  expect(packaging.sort()).toEqual(['deploy/Dockerfile', 'deploy/docker-compose.yml']);
});

test('the runtime image drops onto a v2 host: its tools, PATH, a port-following healthcheck and the v2 entry paths', () => {
  const installs = [...runtimeStage.matchAll(/apt-get install -y --no-install-recommends ([^&]+)/g)].map((m) => m[1]).join(' ').split(/[\s\\]+/);
  for (const tool of ['python3', 'python3-pip', 'python3-venv', 'sqlite3', 'jq', 'unzip', 'build-essential', 'gh', 'ffmpeg', 'git', 'docker-ce-cli', 'procps', 'ripgrep', 'iproute2']) {
    expect(installs).toContain(tool);
  }
  expect(runtimeStage).toMatch(/signed-by=\/etc\/apt\/keyrings\/githubcli-archive-keyring\.gpg\] https:\/\/cli\.github\.com\/packages /);
  expect(runtimeStage).toMatch(/^\s*PATH="\/home\/relay\/\.local\/bin:\/home\/relay\/\.npm-global\/bin:[^"]*\/usr\/local\/bin[^"]*"/m);
  // compose sets PORT; a v2 host sets RELAY_SERVER_PORT, which a baked-in PORT would hide
  expect(runtimeStage).not.toMatch(/^\s*PORT=/m);
  expect(runtimeStage).toMatch(/^EXPOSE 8080$/m);
  const probe = /^HEALTHCHECK [^\n]*\\\n\s*CMD (\[.*\])$/m.exec(runtimeStage)?.[1] ?? '[]';
  expect(probe).toContain("process.env.PORT || process.env.RELAY_SERVER_PORT || '8080'");
  expect(runtimeStage).toMatch(/ln -s \/app\/dist\/relay-server\.mjs \/app\/dist\/relay-server\.js\b/);
  expect(runtimeStage).toMatch(/ln -s \/app\/dist\/relay-updater\.mjs \/app\/scripts\/server\/app-updater\.mjs\b/);
});

const compose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
test.skipIf(compose.status !== 0)('Docker Compose accepts the deploy stack as written', () => {
  const env = { ...process.env, RELAY_UPDATER_TOKEN: 'token' };
  // the env file lives only on the host, so Compose is asked not to read it
  const checked = spawnSync('docker', ['compose', '-f', join(DEPLOY, 'docker-compose.yml'), 'config', '-q', '--no-env-resolution'], { encoding: 'utf8', env });
  expect(checked.stderr).toBe('');
  expect(checked.status).toBe(0);
});

test('relay can hand a worktree to the agent UID, which may then write only that worktree', () => {
  const { relayUid, relayGid, agentUid, agentGid, workMode } = deployFacts();
  expect(agentUid).not.toBe(relayUid);
  expect(agentGid).not.toBe(relayGid);
  // relay is in the agent's group in the image, and Compose's `user:` drops that, so the stack adds it back
  expect(dockerfile).toMatch(/usermod -aG relay-agent relay/);
  expect(relay.group_add).toContain(String(agentGid));
  expect(updater.environment?.['UPDATER_AGENT_UID']).toBe(String(agentUid));
  expect(updater.environment?.['UPDATER_AGENT_GID']).toBe(String(agentGid));
  const relayId: Identity = { uid: relayUid, gids: [relayGid, ...(relay.group_add ?? []).map(Number)] };
  const agent: Identity = { uid: agentUid, gids: [agentGid] };

  // a folder relay creates in the work root takes the root's group only when the root is setgid
  const SETGID = 0o2000;
  const inherited = workMode & SETGID ? agentGid : relayGid;
  const tree: Record<string, { uid: number; gid: number; mode: number }> = {
    '/work': { uid: relayUid, gid: agentGid, mode: workMode },
    // handed over: relay makes it group-writable (a chgrp would also do, relay being in the group)
    '/work/assigned': { uid: relayUid, gid: inherited, mode: 0o2770 },
    '/work/other': { uid: relayUid, gid: inherited, mode: 0o2750 },
  };
  const stat: StatOf = (path) => {
    const entry = tree[path];
    if (!entry) throw new Error(`no ${path}`);
    return { ...entry, isDirectory: () => true };
  };

  expect(mayAccess('/work', '/work', relayId, 'write', stat)).toBe(true);
  expect(mayAccess('/work', '/work/assigned', agent, 'write', stat)).toBe(true);
  expect(mayAccess('/work', '/work/other', agent, 'write', stat)).toBe(false);
  expect(mayAccess('/work', '/work/other', agent, 'read', stat)).toBe(true);
  expect(mayAccess('/work', '/work', agent, 'write', stat)).toBe(false);
});

test("the agent UID, in a group of its own, gets EACCES on Relay's 0700 home and its databases", () => {
  const home = relayHome();
  // the fixture's inner folders and databases take explicit modes, so what opening `home` exposes does not hang on the umask
  for (const dir of ['projects', 'projects/p-a', 'projects/p-b']) chmodSync(join(home, dir), 0o755);
  for (const db of ['global.db', 'projects/p-a/project.db', 'projects/p-b/project.db']) chmodSync(join(home, db), 0o644);
  const me: Identity = { uid: process.getuid?.() ?? 0, gids: [process.getgid?.() ?? 0] };
  const agent: Identity = { uid: me.uid + 1, gids: [(me.gids[0] ?? 0) + 1] };
  const globalDb = join(home, 'global.db');

  expect(optionBFaults(home, agent)).toEqual([]);
  expect(mayAccess(dirname(home), globalDb, agent, 'read')).toBe(false);

  // the same bits read for this process agree with what the kernel answers it
  chmodSync(home, 0o000);
  const kernel = (() => {
    try {
      accessSync(globalDb, constants.R_OK);
      return true;
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe('EACCES');
      return false;
    }
  })();
  expect(mayAccess(dirname(home), globalDb, me, 'read')).toBe(kernel);
  chmodSync(home, 0o755);
  // opened up, the home and every database in it are reported
  expect(optionBFaults(home, agent)).toEqual([`${home} is open to the agent UID (want mode 0700)`, `${globalDb} is reachable by the agent UID`,
    ...['p-a', 'p-b'].map((id) => `${join(home, 'projects', id, 'project.db')} is reachable by the agent UID`)]);
  chmodSync(home, 0o700);
});
