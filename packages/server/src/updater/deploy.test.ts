import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { COMPOSE_VARS } from './config';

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

test('the deploy stack mounts the Docker socket on relay-updater alone and hands it everything Compose needs to rerun the stack', () => {
  const withSocket = Object.entries(services).filter(([, service]) => service.volumes?.some((v) => v.startsWith('/var/run/docker.sock:')));
  expect(withSocket.map(([name]) => name)).toEqual(['relay-updater']);
  expect(dockerfile).toMatch(/install -d -m 0700 -o relay -g relay \/home\/relay\/\.relay-v3/);
  expect(dockerfile).toMatch(/^USER relay$/m);
  expect(dockerfile).not.toMatch(/relay-sandbox|relay-agent|\bsudo\b|Option B/i);
  expect(composeText).not.toMatch(/relay-sandbox|relay-agent|\bsudo\b|Option B|UPDATER_AGENT_/i);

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
  expect(runtimeStage).toMatch(/npm install -g [^\n]*@agentclientprotocol\/claude-agent-acp@0\.115\.0\b/);
  // declared in the runtime stage (an ARG does not cross stages) and carried into the server's environment
  expect(runtimeStage).toMatch(/^ARG RELAY_VERSION=""$/m);
  expect(runtimeStage).toMatch(/^\s*RELAY_VERSION=\$\{RELAY_VERSION\}/m);

  // relay-v3 ships one Dockerfile and one compose file: these
  const listed = spawnSync('git', ['ls-files', '--', '.'], { cwd: join(DEPLOY, '..'), encoding: 'utf8' }).stdout.split('\n');
  const packaging = listed.filter((file) => /(^|\/)(Dockerfile|(docker-)?compose\.ya?ml)$/.test(file));
  expect(packaging.sort()).toEqual(['deploy/Dockerfile', 'deploy/docker-compose.yml', 'docker-compose.yml']);
});

test('the runtime image drops onto a v2 host: its tools, PATH, a port-following healthcheck and the v2 entry paths', () => {
  const installs = [...runtimeStage.matchAll(/apt-get install -y --no-install-recommends ([^&]+)/g)].map((m) => m[1]).join(' ').split(/[\s\\]+/);
  for (const tool of ['python3', 'python3-pip', 'python3-venv', 'sqlite3', 'jq', 'unzip', 'build-essential', 'gh', 'ffmpeg', 'git', 'docker-ce-cli', 'procps', 'ripgrep', 'iproute2', 'chromium', 'fonts-liberation', 'fonts-dejavu-core']) {
    expect(installs).toContain(tool);
  }
  expect(runtimeStage).toMatch(/signed-by=\/etc\/apt\/keyrings\/githubcli-archive-keyring\.gpg\] https:\/\/cli\.github\.com\/packages /);
  expect(runtimeStage).toMatch(/^\s*PATH="\/home\/relay\/\.local\/bin:\/home\/relay\/\.npm-global\/bin:[^"]*\/usr\/local\/bin[^"]*"/m);
  // compose sets PORT; a v2 host sets RELAY_SERVER_PORT, which a baked-in PORT would hide
  expect(runtimeStage).not.toMatch(/^\s*PORT=/m);
  expect(runtimeStage).toMatch(/^\s*CHROME_PATH=\/usr\/bin\/chromium\b/m);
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
