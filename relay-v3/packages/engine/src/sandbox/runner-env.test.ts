import { expect, test } from 'vitest';
import { readOnlyGitEnv } from '../git/git';
import { concurrencyHints } from '../pipeline/containment';
import { isAllowedHostVar, runnerEnv } from './runner-env';

const SECRETS = {
  RELAY_UPDATER_TOKEN: 'updater-secret', UPDATER_TOKEN: 'updater-secret-2', RELAY_TOOL_TOKEN: 'tool-secret', RELAY_ADMIN_TOKEN: 'admin-secret',
  AWS_ACCESS_KEY_ID: 'AKIA', AWS_SECRET_ACCESS_KEY: 'aws-secret', DOCKER_HOST: 'tcp://10.0.0.1:2375', DOCKER_CONFIG: '/root/.docker',
  DATABASE_URL: 'postgres://u:p@db/x', STRIPE_SECRET_KEY: 'sk_live', MY_PASSWORD: 'hunter2', GITHUB_TOKEN: 'ghp_x', SSH_AUTH_SOCK: '/tmp/ssh',
  LD_PRELOAD: '/evil.so', RELAY_UPDATER_URL: 'http://127.0.0.1:4179', GIT_DIR: '/elsewhere/.git',
};

test('a runner keeps only the allowlisted host variables: runtime, locale, PATH and provider sign-in', () => {
  const host = {
    PATH: '/usr/bin', HOME: '/home/relay', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC', TERM: 'xterm', TMPDIR: '/tmp',
    ANTHROPIC_API_KEY: 'sk-ant', CLAUDE_CODE_OAUTH_TOKEN: 'oauth', OPENAI_API_KEY: 'sk-oai', GEMINI_API_KEY: 'g', NODE_EXTRA_CA_CERTS: '/ca.pem',
    ...SECRETS,
  };
  const env = runnerEnv(host);
  expect(env).toEqual({
    PATH: '/usr/bin', HOME: '/home/relay', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC', TERM: 'xterm', TMPDIR: '/tmp',
    ANTHROPIC_API_KEY: 'sk-ant', CLAUDE_CODE_OAUTH_TOKEN: 'oauth', OPENAI_API_KEY: 'sk-oai', GEMINI_API_KEY: 'g', NODE_EXTRA_CA_CERTS: '/ca.pem',
  });
  for (const name of Object.keys(SECRETS)) expect(isAllowedHostVar(name)).toBe(false);
});

test('what the engine sets passes, M42/02 read-only git keys and M43 hints included, but never a denied secret', () => {
  const set = {
    ...readOnlyGitEnv(), ...concurrencyHints(4, 2048, {}), OPENCODE_HOME: '/srv/oc', TMPDIR: '/runtime/tmp',
    RELAY_TOOL_TOKEN: 'tool-secret', RELAY_UPDATER_TOKEN: 'u', UPDATER_TOKEN: 'u2', AWS_PROFILE: 'prod', DOCKER_HOST: 'unix:///var/run/docker.sock',
  };
  const env = runnerEnv({ PATH: '/usr/bin', TMPDIR: '/tmp' }, set);
  expect(env).toMatchObject({ ...readOnlyGitEnv(), ...concurrencyHints(4, 2048, {}), OPENCODE_HOME: '/srv/oc', TMPDIR: '/runtime/tmp', PATH: '/usr/bin' });
  for (const name of ['RELAY_TOOL_TOKEN', 'RELAY_UPDATER_TOKEN', 'UPDATER_TOKEN', 'AWS_PROFILE', 'DOCKER_HOST']) expect(env).not.toHaveProperty(name);
});

test('read-only git keys and containment hints the host itself exports pass; other GIT_ and RELAY_ variables do not', () => {
  const host = { ...readOnlyGitEnv(), RELAY_CPU_BUDGET: '4', GOMAXPROCS: '4', MAKEFLAGS: '-j4', GIT_DIR: '/x', GIT_WORK_TREE: '/y', RELAY_PROJECT_DIR: '/p' };
  const env = runnerEnv(host);
  expect(env).toEqual({ ...readOnlyGitEnv(), RELAY_CPU_BUDGET: '4', GOMAXPROCS: '4', MAKEFLAGS: '-j4' });
});

test('NODE_OPTIONS never passes from the host and keeps only the heap cap when the engine sets it; provider prefixes stay narrow', () => {
  const host = {
    NODE_OPTIONS: '--require /tmp/evil.js', CLAUDE_CONFIG_DIR: '/home/relay/.claude', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_SESSION_SECRET: 's',
    GOOGLE_API_KEY: 'g', GOOGLE_CLOUD_PROJECT: 'p', GOOGLE_OAUTH_CLIENT_SECRET: 'oauth-secret',
  };
  expect(runnerEnv(host)).toEqual({ CLAUDE_CONFIG_DIR: '/home/relay/.claude', CLAUDE_CODE_USE_VERTEX: '1', GOOGLE_API_KEY: 'g', GOOGLE_CLOUD_PROJECT: 'p' });
  const hints = concurrencyHints(4, 2048, { NODE_OPTIONS: '--require /tmp/evil.js' });
  expect(runnerEnv({}, hints).NODE_OPTIONS).toMatch(/^--max-old-space-size=\d+$/);
  expect(runnerEnv({}, { NODE_OPTIONS: '--require /tmp/evil.js' })).not.toHaveProperty('NODE_OPTIONS');
});
