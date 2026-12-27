import { expect, test, vi } from 'vitest';
import type { RunCommand } from '../updater/commands';
import { dockerEndpointOf, endpointRunner } from './docker-endpoint';

const answering = (output: string, code = 0) => vi.fn<RunCommand>(async () => ({ code, output }));

test('the active context\'s local socket is pinned as DOCKER_HOST, replacing DOCKER_CONTEXT', async () => {
  const run = answering('unix:///Users/x/.docker/run/docker.sock\n');
  await expect(dockerEndpointOf({ HOME: '/Users/x', DOCKER_CONTEXT: 'desktop-linux' }, { run })()).resolves.toEqual({ env: { HOME: '/Users/x', DOCKER_HOST: 'unix:///Users/x/.docker/run/docker.sock' }, remote: null });
});

test('an explicit DOCKER_HOST wins without asking Docker', async () => {
  const run = answering('unix:///other.sock');
  await expect(dockerEndpointOf({ DOCKER_HOST: 'tcp://10.0.0.1:2375', DOCKER_CONTEXT: 'c' }, { run })()).resolves.toEqual({ env: { DOCKER_HOST: 'tcp://10.0.0.1:2375' }, remote: null });
  expect(run).not.toHaveBeenCalled();
});

test('a remote context is named and left alone, and no Docker changes nothing', async () => {
  const env = { DOCKER_CONTEXT: 'build-box' };
  await expect(dockerEndpointOf(env, { run: answering('ssh://me@build-box') })()).resolves.toEqual({ env, remote: 'ssh://me@build-box' });
  await expect(dockerEndpointOf(env, { run: answering('spawn docker ENOENT', 1) })()).resolves.toEqual({ env, remote: null });
});

test('commands follow a context activated between two calls; a burst asks once and a failed look-up is not kept', async () => {
  let time = 0;
  const run = answering('unix:///var/run/docker.sock');
  const endpoint = dockerEndpointOf({}, { run, now: () => time });
  // `docker` is the only command given the endpoint, so a stand-in runner reads the environment each one would see
  const hostOf = async () => {
    let seen: string | undefined;
    await endpointRunner(endpoint, (env = {}) => {
      seen = env['DOCKER_HOST'];
      return { PATH: '/nonexistent' };
    })('docker', ['info'], 1_000);
    return seen;
  };
  await expect(Promise.all([hostOf(), hostOf()])).resolves.toEqual(['unix:///var/run/docker.sock', 'unix:///var/run/docker.sock']);
  expect(run).toHaveBeenCalledTimes(1);

  time = 2_000;
  run.mockResolvedValueOnce({ code: 1, output: 'docker timed out after 3000 ms' });
  await expect(hostOf()).resolves.toBeUndefined();
  run.mockResolvedValue({ code: 0, output: 'unix:///Users/x/.docker/run/docker.sock' });
  await expect(hostOf()).resolves.toBe('unix:///Users/x/.docker/run/docker.sock');
});
