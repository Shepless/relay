import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { COMPOSE_VARS } from './config';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY = join(ROOT, 'deploy');

const composeText = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
const dockerfile = readFileSync(join(DEPLOY, 'Dockerfile'), 'utf8');
const runtimeStage = dockerfile.slice(dockerfile.search(/^FROM .* AS runtime$/m));

/** The text of one top-level service block (two-space indent) of the compose file. */
const serviceBlock = (name: string): string => new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|(?![\\s\\S]))`, 'm').exec(composeText)?.[1] ?? '';
const relay = serviceBlock('relay');
const docker = serviceBlock('relay-docker');

test('the root compose file runs relay and relay-docker always-on, with the Docker socket on relay-docker alone and every interpolated variable forwarded to it', () => {
  expect(relay).not.toBe('');
  expect(docker).not.toBe('');
  expect(composeText).not.toMatch(/^\s*profiles:/m);
  expect(composeText).not.toContain('10.99.0.1');
  expect(relay).not.toContain('/var/run/docker.sock');
  expect(docker).toContain('/var/run/docker.sock:/var/run/docker.sock');
  expect(dockerfile).toMatch(/install -d -m 0700 -o relay -g relay \/home\/relay\/\.relay-v3/);
  expect(dockerfile).toMatch(/^USER relay$/m);
  expect(dockerfile).not.toMatch(/relay-sandbox|relay-agent|\bsudo\b|Option B/i);
  expect(composeText).not.toMatch(/relay-sandbox|relay-agent|\bsudo\b|Option B|UPDATER_AGENT_/i);

  // every variable the file interpolates reaches relay-docker, so an in-app `compose up` never reverts to a default
  const interpolated = [...new Set([...composeText.matchAll(/\$\{([A-Z_]+)/g)].map((m) => m[1] ?? ''))].sort();
  expect(interpolated).toEqual([...COMPOSE_VARS].sort());
  const environment = docker.slice(docker.indexOf('    environment:'), docker.indexOf('    volumes:'));
  for (const name of interpolated) expect(environment).toMatch(new RegExp(`^      ${name}: `, 'm'));
  // the sidecar's healthcheck probes its own port
  expect(docker).toContain("fetch('http://127.0.0.1:4179/healthz').then((r) => process.exit(r.ok ? 0 : 1)");
  expect(docker).toMatch(/RELAY_DOCKER_PORT: "4179"/);
});

test('the one runtime image carries ffmpeg/ffprobe and the unpinned ACP adapter, and is stamped with the release it was built for', () => {
  expect(runtimeStage).toMatch(/^FROM debian:bookworm-slim AS runtime$/m);
  expect(dockerfile).toMatch(/^FROM [^\n]* debian:bookworm-slim AS builder$/m);
  expect(runtimeStage).toMatch(/RELAY_TOOLS=\/opt\/relay-tools sh [^\n]*relay-setup-tools\.sh/);
  // Debian's ffmpeg package installs both ffmpeg and ffprobe
  expect(runtimeStage).toMatch(/apt-get install -y --no-install-recommends [^\n]*\bffmpeg\b/);
  expect(runtimeStage).toMatch(/npm install -g [^\n]*@agentclientprotocol\/claude-agent-acp(?=\s|$)/);
  // declared in the runtime stage (an ARG does not cross stages) and carried into the server's environment
  expect(runtimeStage).toMatch(/^ARG RELAY_VERSION=""$/m);
  expect(runtimeStage).toMatch(/^\s*RELAY_VERSION=\$\{RELAY_VERSION\}/m);

  // relay-v3 ships one Dockerfile and one compose file: these
  const listed = spawnSync('git', ['ls-files', '--', '.'], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n');
  const packaging = listed.filter((file) => /(^|\/)(Dockerfile|(docker-)?compose\.ya?ml)$/.test(file));
  expect(packaging.sort()).toEqual(['deploy/Dockerfile', 'docker-compose.yml']);
});

test('the runtime image drops onto a v2 host: its tools, PATH, a port-following healthcheck and the v2 entry paths', () => {
  const installs = [...runtimeStage.matchAll(/apt-get install -y --no-install-recommends ([^&]+)/g)].map((m) => m[1]).join(' ').split(/[\s\\]+/);
  for (const tool of ['python3', 'python3-pip', 'python3-venv', 'sqlite3', 'jq', 'unzip', 'build-essential', 'gh', 'ffmpeg', 'git', 'docker-ce-cli', 'procps', 'ripgrep', 'iproute2', 'chromium', 'fonts-liberation', 'fonts-dejavu-core']) {
    expect(installs).toContain(tool);
  }
  expect(runtimeStage).toMatch(/signed-by=\/etc\/apt\/keyrings\/githubcli-archive-keyring\.gpg\] https:\/\/cli\.github\.com\/packages /);
  const path = /^\s*PATH="([^"]+)"/m.exec(runtimeStage)?.[1]?.split(':');
  expect(path?.slice(0, 5)).toEqual(['/home/relay/.relay/tools/bin', '/home/relay/.relay/tools/cargo/bin', '/opt/relay-tools/node/bin', '/home/relay/.local/bin', '/home/relay/.npm-global/bin']);
  expect(path).toContain('/usr/local/bin');
  // compose sets PORT; a v2 host sets RELAY_SERVER_PORT, which a baked-in PORT would hide
  expect(runtimeStage).not.toMatch(/^\s*PORT=/m);
  expect(runtimeStage).toMatch(/^\s*CHROME_PATH=\/usr\/bin\/chromium\b/m);
  expect(runtimeStage).toMatch(/^EXPOSE 8080$/m);
  const probe = /^HEALTHCHECK [^\n]*\\\n\s*CMD (\[.*\])$/m.exec(runtimeStage)?.[1] ?? '[]';
  expect(probe).toContain("process.env.PORT || process.env.RELAY_SERVER_PORT || '8080'");
  expect(runtimeStage).toMatch(/ln -s \/app\/dist\/relay-server\.mjs \/app\/dist\/relay-server\.js\b/);
  expect(runtimeStage).toMatch(/ln -s \/app\/dist\/relay-docker\.mjs \/app\/dist\/relay-updater\.mjs\b/);
  expect(runtimeStage).toMatch(/ln -s \/app\/dist\/relay-docker\.mjs \/app\/scripts\/server\/app-updater\.mjs\b/);
});

const compose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
test.skipIf(compose.status !== 0).each([['RELAY_DOCKER_TOKEN'], ['RELAY_UPDATER_TOKEN']])('Docker Compose accepts the root stack as written with %s', (tokenVar) => {
  const env = { ...process.env, [tokenVar]: 'token' };
  delete env[tokenVar === 'RELAY_DOCKER_TOKEN' ? 'RELAY_UPDATER_TOKEN' : 'RELAY_DOCKER_TOKEN'];
  const checked = spawnSync('docker', ['compose', '-f', 'docker-compose.yml', 'config', '-q'], { cwd: ROOT, encoding: 'utf8', env });
  expect(checked.stderr).toBe('');
  expect(checked.status).toBe(0);
});

test.skipIf(compose.status !== 0).each<[Record<string, string>, string]>([
  [{}, '8080'],
  [{ PORT: '7070' }, '7070'],
  [{ RELAY_PORT: '6060', PORT: '7070' }, '6060'],
])('Docker Compose hands the server, its health check and the updater one port: %o', (set, port) => {
  const env = { ...process.env, RELAY_DOCKER_TOKEN: 'token', RELAY_PORT: '', PORT: '', ...set };
  const resolved = spawnSync('docker', ['compose', '--env-file', '/dev/null', '-f', 'docker-compose.yml', 'config', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', env });
  const { services } = JSON.parse(resolved.stdout) as { services: Record<string, { environment: Record<string, string> }> };
  // the server prefers RELAY_PORT and the image's health check reads PORT, so both must say the same
  for (const name of ['relay', 'relay-docker']) expect(services[name]?.environment).toMatchObject({ PORT: port, RELAY_PORT: port });
  expect(services['relay-docker']?.environment['RELAY_DOCKER_HEALTH_URL']).toBe(`http://127.0.0.1:${port}/api/health`);
});
