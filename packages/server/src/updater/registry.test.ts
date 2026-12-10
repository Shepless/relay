import { expect, test } from 'vitest';
import { registryVersion } from './registry';

const respond = (routes: Record<string, unknown>) => async (input: string | URL | Request): Promise<Response> => {
  const path = new URL(String(input)).pathname.replace('/v2/shepless/relay/', '');
  return path in routes ? Response.json(routes[path]) : new Response('missing', { status: 404 });
};
const config = (env: string[]) => ({ config: { Env: ['PATH=/usr/bin', ...env] } });

test('the version is the RELAY_VERSION in the image config blob', async () => {
  const get = respond({ 'manifests/sha256:m': { config: { digest: 'sha256:c' } }, 'blobs/sha256:c': config(['RELAY_VERSION=3.13.0']) });
  expect(await registryVersion(get, 'reg:5000', 'shepless/relay', 'sha256:m')).toBe('3.13.0');
});

test('a multi-arch index is followed past attestation entries to the real image', async () => {
  const get = respond({
    'manifests/sha256:idx': { manifests: [{ digest: 'sha256:att', platform: { architecture: 'unknown' } }, { digest: 'sha256:img', platform: { architecture: 'amd64' } }] },
    'manifests/sha256:img': { config: { digest: 'sha256:c' } },
    'blobs/sha256:c': config(['RELAY_VERSION=3.13.0']),
  });
  expect(await registryVersion(get, 'reg:5000', 'shepless/relay', 'sha256:idx')).toBe('3.13.0');
});

test('no version when the image bakes none (empty), or the registry cannot answer', async () => {
  const empty = respond({ 'manifests/sha256:m': { config: { digest: 'sha256:c' } }, 'blobs/sha256:c': config(['RELAY_VERSION=']) });
  expect(await registryVersion(empty, 'reg:5000', 'shepless/relay', 'sha256:m')).toBeNull();
  expect(await registryVersion(respond({}), 'reg:5000', 'shepless/relay', 'sha256:m')).toBeNull();
  expect(await registryVersion(async () => Promise.reject(new Error('down')), 'reg:5000', 'shepless/relay', 'sha256:m')).toBeNull();
});
